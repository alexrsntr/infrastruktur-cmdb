import { looksLikeVm, normalizeVmName, type CheckmkVmConfig, type VmFinding } from '../../../shared/vms';
import { detailFacts, readCheckmkDetails } from './checkmkDetails';
import { defaultHttp, excerpt, networkHint, parseJson, VmSourceError, type HttpResponse } from '../http';
import { ago, fmtDay, num, str, toIso, type CollectOptions, type CollectResult } from './types';
import { trimUrl } from './manageengine';

/**
 * Checkmk (2.0 or newer, every edition): REST API of one site, signed in as an automation user, read only.
 * One request: the monitored hosts with their state (GET …/domain-types/host/collections/all with Livestatus columns).
 * Hosts of remote sites are included when the central site is asked.
 */

/** Host columns – the first list is complete, the second works on every version */
export const CHECKMK_COLUMNS = [
  'name',
  'alias',
  'address',
  'state',
  'has_been_checked',
  'last_state_change',
  'last_check',
  'plugin_output',
  'num_services_crit',
  'num_services_warn',
  'num_services_unknown',
  'labels',
  'filename',
];
export const CHECKMK_MIN_COLUMNS = ['name', 'address', 'state'];

/** https://server/mysite, …/mysite/check_mk/ or the API address itself → https://server/mysite */
export function checkmkSite(url: string): string {
  return trimUrl(url).replace(/\/check_mk(\/.*)?$/i, '');
}

export function checkmkHostsUrl(cfg: Pick<CheckmkVmConfig, 'url'>, columns: string[]): string {
  return `${checkmkSite(cfg.url)}/check_mk/api/1.0/domain-types/host/collections/all?${columns.map((c) => `columns=${encodeURIComponent(c)}`).join('&')}`;
}

const STATES: Record<number, string> = { 0: 'UP', 1: 'DOWN', 2: 'UNREACHABLE' };
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** Folder of the host from the Livestatus "filename" (/wato/muc/servers/hosts.mk → muc/servers) */
function folderOf(filename: string | null): string | null {
  if (!filename) return null;
  const m = /^\/?wato\/(.*?)\/?hosts\.mk$/i.exec(filename);
  if (!m) return null;
  return m[1] ? m[1] : 'Main';
}

async function readHosts(cfg: CheckmkVmConfig, columns: string[], opts: CollectOptions): Promise<HttpResponse> {
  const http = opts.deps.http ?? defaultHttp;
  if (!cfg.username || !opts.secrets.apiToken)
    throw new VmSourceError('Automation user and secret are needed', 'auth', 'Checkmk: Setup → Users → an automation user (e.g. "cmdb") → Automation secret');
  try {
    return await http({
      url: checkmkHostsUrl(cfg, columns),
      ca: cfg.caPem,
      headers: { authorization: `Bearer ${cfg.username} ${opts.secrets.apiToken}` },
      timeoutMs: 120_000,
    });
  } catch (err) {
    throw new VmSourceError(`Checkmk: ${(err as Error).message}`, 'query', networkHint(err) ?? `${checkmkSite(cfg.url)} must be reachable (HTTPS)`);
  }
}

function failure(res: HttpResponse, cfg: CheckmkVmConfig): VmSourceError {
  if (res.status === 401)
    return new VmSourceError('Checkmk sign-in failed (HTTP 401)', 'auth', 'Automation user or automation secret is wrong (Checkmk: Setup → Users → the user → Automation secret)', 401);
  if (res.status === 403)
    return new VmSourceError(`Checkmk: no permission (HTTP 403) ${excerpt(res.text, 160)}`.trim(), 'auth', 'The automation user needs a role that may see all hosts (e.g. Administrator, or a role with "See all host and services")', 403);
  if (res.status === 404)
    return new VmSourceError('Checkmk: REST API not found (HTTP 404)', 'query', `Check the URL – the address of the site, e.g. https://monitoring.example.com/mysite (now: ${checkmkSite(cfg.url)}). The REST API needs Checkmk 2.0 or newer.`, 404);
  return new VmSourceError(`Checkmk: HTTP ${res.status} ${excerpt(res.text)}`, 'query', null, res.status);
}

interface HostCollection {
  value?: { id?: string; title?: string; extensions?: Record<string, unknown> }[];
}

export function mapCheckmk(h: Record<string, unknown>, opts: Pick<CollectOptions, 'settings'>, siteUrl: string): VmFinding {
  const name = (str(h.name) ?? '').trim();
  const state = num(h.state);
  const checked = !(h.has_been_checked === 0 || h.has_been_checked === false);
  const labels = h.labels && typeof h.labels === 'object' && !Array.isArray(h.labels) ? (h.labels as Record<string, unknown>) : {};
  const label = (k: string) => str(labels[k]);
  const address = str(h.address);
  const since = toIso(h.last_state_change);
  const up = checked && state === 0;
  const stateText = !checked ? 'PENDING' : (STATES[state ?? -1] ?? `state ${state ?? '?'}`);
  const vsphere = label('cmk/vsphere_object');
  const family = label('cmk/os_family');
  const os = label('cmk/os_name') ?? (family ? family.charAt(0).toUpperCase() + family.slice(1) : null);
  const fqdn = [name, address].find((v) => v && v.includes('.') && !IPV4.test(v)) ?? null;
  const crit = num(h.num_services_crit) ?? 0;
  const warn = num(h.num_services_warn) ?? 0;
  const unknown = num(h.num_services_unknown) ?? 0;
  const hasCounts = 'num_services_crit' in h;
  const folder = folderOf(str(h.filename));
  const output = str(h.plugin_output);
  let health: VmFinding['health'] = 'ok';
  let note: string | null = null;
  if (!checked) {
    health = 'warn';
    note = 'In Checkmk, but not checked yet (pending)';
  } else if (!up) {
    health = 'warn';
    note = `Host ${stateText}${since ? ` since ${fmtDay(since)} (${ago(since)})` : ''}`;
  }
  const site = checkmkSite(siteUrl);
  return {
    key: name.toLowerCase(),
    name,
    category: 'monitoring',
    fqdn: fqdn?.toLowerCase() ?? null,
    os,
    ip: address && IPV4.test(address) ? address : null,
    platform: vsphere === 'vm' ? 'VMware vSphere' : null,
    virtual: vsphere === 'vm' ? true : vsphere === 'server' ? false : null,
    power: up ? 'on' : null,
    health,
    health_note: note,
    // down for longer than "outdated after" days: probably switched off for good
    stale: checked && !up && !!since && Date.now() - Date.parse(since) > opts.settings.staleDays * 86_400_000,
    last_activity: up ? (toIso(h.last_check) ?? new Date().toISOString()) : null,
    url: name ? `${site}/check_mk/view.py?view_name=host&host=${encodeURIComponent(name)}` : site,
    facts: [
      ['Host state', `${stateText}${since && checked ? ` since ${fmtDay(since)}` : ''}`],
      ...(hasCounts ? ([['Services', crit || warn || unknown ? [crit && `${crit} CRIT`, warn && `${warn} WARN`, unknown && `${unknown} UNKNOWN`].filter(Boolean).join(' · ') : 'all OK']] as [string, string][]) : []),
      ...(folder ? ([['Folder', folder]] as [string, string][]) : []),
      ['Address', address ?? '–'],
      ...(output && !up ? ([['Output', output.slice(0, 160)]] as [string, string][]) : []),
    ],
    raw: h,
  };
}

export async function collectCheckmkVms(cfg: CheckmkVmConfig, opts: CollectOptions): Promise<CollectResult> {
  const warnings: string[] = [];
  let res = await readHosts(cfg, CHECKMK_COLUMNS, opts);
  // an older version may not know a column → ask again with the basic columns
  if (res.status === 400) {
    const first = excerpt(res.text, 160);
    res = await readHosts(cfg, CHECKMK_MIN_COLUMNS, opts);
    if (res.status < 400) warnings.push(`Checkmk: only name, address and state could be read (${first})`);
  }
  if (res.status >= 400) throw failure(res, cfg);
  const json = parseJson<HostCollection>(res, 'Checkmk');
  if (!Array.isArray(json.value)) throw new VmSourceError('Checkmk: unexpected answer (no "value" list)', 'query', 'Check the URL – the address of the site, e.g. https://monitoring.example.com/mysite', res.status);
  const hosts = json.value.map((v) => ({ name: v.id ?? v.title, ...(v.extensions ?? {}) }) as Record<string, unknown>);
  if (!hosts.length) warnings.push('Checkmk: no hosts visible – may the automation user see all hosts (role, contact groups)?');
  const found = hosts.map((h) => mapCheckmk(h, opts, cfg.url)).filter((f) => f.name);
  opts.progress?.(`Checkmk: ${found.length} hosts read`);
  if (cfg.details !== false && found.length) warnings.push(...(await addDetails(cfg, found, opts)));
  return { found, warnings, partial: !hosts.length };
}

/** Name of the site in the URL: https://server/mysite → mysite */
const siteOfUrl = (url: string) => checkmkSite(url).split('/').pop() ?? '';

/** Host (lower case) → site that monitors it, from the setup (with distributed monitoring the hosts are spread over sites) */
async function readSites(cfg: CheckmkVmConfig, opts: CollectOptions): Promise<Map<string, string> | string> {
  const http = opts.deps.http ?? defaultHttp;
  let res: HttpResponse;
  try {
    res = await http({
      url: `${checkmkSite(cfg.url)}/check_mk/api/1.0/domain-types/host_config/collections/all?effective_attributes=true`,
      ca: cfg.caPem,
      headers: { authorization: `Bearer ${cfg.username} ${opts.secrets.apiToken}` },
      timeoutMs: 180_000,
    });
  } catch (err) {
    return (err as Error).message;
  }
  if (res.status >= 400) return `HTTP ${res.status} ${excerpt(res.text, 160)}`;
  let json: HostCollection;
  try {
    json = JSON.parse(res.text) as HostCollection;
  } catch {
    return 'not JSON';
  }
  const sites = new Map<string, string>();
  for (const v of json.value ?? []) {
    const ext = (v.extensions ?? {}) as Record<string, Record<string, unknown> | undefined>;
    const site = str(ext.effective_attributes?.site) ?? str(ext.attributes?.site);
    const name = str(v.id ?? v.title);
    if (name && site) sites.set(name.toLowerCase(), site);
  }
  return sites;
}

/**
 * CPU / RAM (Ø 7 days) and disk space – only for hosts that are VMs (known to the CMDB, VM name pattern or VMware label).
 * "Check connection" tries one host.
 */
async function addDetails(cfg: CheckmkVmConfig, found: VmFinding[], opts: CollectOptions): Promise<string[]> {
  const warnings: string[] = [];
  const vms = found.filter((f) => {
    const key = normalizeVmName(f.name).key;
    return !!key && (opts.vmNames?.has(key) || looksLikeVm(key, f.virtual, opts.settings));
  });
  if (!vms.length) return warnings;
  // values younger than DETAILS_FRESH_MS are kept; the others are read again, the oldest first, as long as the time lasts
  const prev = opts.previousDetails;
  const age = (f: VmFinding) => {
    const at = prev?.get(f.key)?.at;
    return at ? Date.parse(at) || 0 : 0;
  };
  const todo = opts.probe ? vms.slice(0, 1) : vms.filter((f) => Date.now() - age(f) > DETAILS_FRESH_MS).sort((a, b) => age(a) - age(b));
  if (todo.length) {
    const deadline = Date.now() + (opts.deps.detailsBudgetMs ?? DETAILS_BUDGET_MS);
    opts.progress?.('Checkmk: reading the sites of the hosts…');
    const sites = await readSites(cfg, opts);
    const defaultSite = siteOfUrl(cfg.url);
    if (typeof sites === 'string') warnings.push(`Checkmk: the site of the hosts could not be read from the setup (${sites}) – the 7-day averages are asked at site ${defaultSite}`);
    const { details, warnings: w } = await readCheckmkDetails(
      cfg,
      todo.map((f) => ({ name: f.name, site: typeof sites === 'string' ? null : (sites.get(f.name.toLowerCase()) ?? null) })),
      defaultSite,
      opts,
      deadline,
    );
    if (opts.cancelled?.()) throw new VmSourceError('Cancelled by an administrator', 'query');
    warnings.push(...w);
    const now = new Date().toISOString();
    for (const f of todo) {
      const d = details.get(f.name.toLowerCase());
      if (!d) continue;
      f.details = { at: now, facts: detailFacts(d) };
      if (d.ramTotalGb && !f.ram_gb) f.ram_gb = Math.round(d.ramTotalGb);
    }
    const without = vms.filter((f) => !f.details && !prev?.get(f.key)).length;
    if (!opts.probe && details.size < todo.length && without)
      warnings.push(`Checkmk: CPU / RAM / disk read for ${details.size} VMs in this run, ${without} VMs have no values yet – they follow in the next runs (or click “Run now” again)`);
  }
  // the values of the last runs stay until they are read again
  for (const f of vms) {
    f.details ??= prev?.get(f.key) ?? null;
    if (f.details?.facts?.length) f.facts = [...(f.facts ?? []), ...f.details.facts];
  }
  return warnings;
}

/** CPU / RAM / disk of a VM are read again after this time … */
const DETAILS_FRESH_MS = 20 * 3_600_000;
/** … and at most for this long per run (the rest follows in the next run) */
const DETAILS_BUDGET_MS = 8 * 60_000;
