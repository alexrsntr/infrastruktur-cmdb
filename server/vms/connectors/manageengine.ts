import { platformFromHardware, type ManageEngineVmConfig, type VmFinding } from '../../../shared/vms';
import { defaultHttp, excerpt, networkHint, parseJson, VmSourceError, type HttpResponse } from '../http';
import { ago, daysAgo, fmtDay, num, pick, str, toIso, type CollectOptions, type CollectResult } from './types';

/**
 * ManageEngine Endpoint Central / Patch Manager Plus REST API 1.4 – cloud (Zoho OAuth) or on-premises (API token).
 * Field names differ between products and builds, so every field is read from several possible names;
 * what is missing becomes a warning of the run (visible under Sources), not an error.
 */

const PAGE = 1000;

export function trimUrl(u: string): string {
  return u.trim().replace(/\/+$/, '');
}

export async function manageEngineAuthHeader(cfg: ManageEngineVmConfig, opts: CollectOptions): Promise<string> {
  const http = opts.deps.http ?? defaultHttp;
  if (cfg.variant === 'onprem') {
    if (!opts.secrets.apiToken) throw new VmSourceError('No API token stored', 'auth', 'Create an API token in Endpoint Central (Admin → Integrations → API Explorer → Authentication) and enter it');
    return opts.secrets.apiToken;
  }
  const accounts = trimUrl(cfg.accountsUrl || 'https://accounts.zoho.com');
  if (!opts.secrets.clientSecret || !opts.secrets.refreshToken || !cfg.clientId)
    throw new VmSourceError('Client ID, client secret and refresh token are needed', 'auth', 'Create a "Self Client" in the Zoho API console of your data centre and generate a refresh token with the READ scopes');
  const form = new URLSearchParams({
    refresh_token: opts.secrets.refreshToken,
    client_id: cfg.clientId,
    client_secret: opts.secrets.clientSecret,
    grant_type: 'refresh_token',
  });
  let res: HttpResponse;
  try {
    res = await http({ url: `${accounts}/oauth/v2/token`, method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString(), ca: cfg.caPem });
  } catch (err) {
    throw new VmSourceError(`Zoho sign-in: ${(err as Error).message}`, 'auth', networkHint(err) ?? `${accounts} must be reachable`);
  }
  const json = parseJson<{ access_token?: string; error?: string }>(res, 'Zoho sign-in');
  if (!json.access_token) {
    const code = json.error ?? `HTTP ${res.status}`;
    const hint =
      code === 'invalid_code'
        ? 'The refresh token is invalid or expired – generate a new one (Self Client) and check that accounts URL and data centre match (.eu / .com / .in …)'
        : code === 'invalid_client'
          ? 'Client ID or client secret is wrong, or they belong to another data centre (.eu / .com)'
          : 'Check client ID, client secret, refresh token and the accounts URL';
    throw new VmSourceError(`Zoho sign-in failed: ${code}`, 'auth', hint, res.status);
  }
  return `Zoho-oauthtoken ${json.access_token}`;
}

/** Reads all pages of a list endpoint. truncated: the paging did not end cleanly. */
async function readList(cfg: ManageEngineVmConfig, auth: string, path: string, listKeys: string[], opts: CollectOptions): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
  const http = opts.deps.http ?? defaultHttp;
  const base = trimUrl(cfg.baseUrl);
  const out: Record<string, unknown>[] = [];
  let previousFirst: string | null = null;
  for (let page = 1; page <= 200; page++) {
    const url = `${base}${path}${path.includes('?') ? '&' : '?'}page=${page}&pagelimit=${PAGE}`;
    let res: HttpResponse;
    try {
      res = await http({ url, headers: { authorization: auth }, ca: cfg.caPem, timeoutMs: 60_000 });
    } catch (err) {
      throw new VmSourceError(`ManageEngine: ${(err as Error).message}`, 'query', networkHint(err));
    }
    if (res.status === 401 || res.status === 403)
      throw new VmSourceError(`ManageEngine: HTTP ${res.status} ${excerpt(res.text, 160)}`, 'auth', cfg.variant === 'cloud' ? 'The OAuth token lacks the READ scopes (Common.READ, PatchMgmt.READ) or the user has no access' : 'The API token is invalid or the user has no API / read permission', res.status);
    if (res.status === 404) throw new VmSourceError(`ManageEngine: ${path} not found (HTTP 404)`, 'query', 'Check the base URL (e.g. https://server:8383 or https://endpointcentral.manageengine.eu) – API version 1.4 is needed', 404);
    if (res.status >= 400) throw new VmSourceError(`ManageEngine: HTTP ${res.status} ${excerpt(res.text)}`, 'query', null, res.status);
    const json = parseJson<Record<string, unknown>>(res, 'ManageEngine');
    if (json.status === 'error' || json.error_code) throw new VmSourceError(`ManageEngine: ${str(json.error_description) ?? str(json.error_code) ?? 'error'}`, 'query', null, res.status);
    const body = (json.message_response ?? json) as Record<string, unknown>;
    const list = (listKeys.map((k) => body[k]).find(Array.isArray) as Record<string, unknown>[] | undefined) ?? [];
    if (!list.length) return { rows: out, truncated: false };
    // a server that ignores "page" returns the same page again
    const first = JSON.stringify(list[0]);
    if (first === previousFirst) return { rows: out, truncated: true };
    previousFirst = first;
    out.push(...list);
    const total = num(body.total) ?? num(body.total_count);
    if (opts.probe) return { rows: out, truncated: false };
    if (total !== null ? out.length >= total : list.length < PAGE) return { rows: out, truncated: false };
  }
  return { rows: out, truncated: true };
}

const PATCH_COUNT_KEYS = ['missing_patches', 'missing_patch_count', 'total_missing_patches', 'missingpatches'];

function patchInfo(r: Record<string, unknown>): { missing: number | null; critical: number | null; health: string | null } {
  let missing = num(pick(r, ...PATCH_COUNT_KEYS));
  if (missing === null) {
    // some builds report the missing patches per severity
    const parts = Object.entries(r)
      .filter(([k]) => /^(critical|important|moderate|low|unrated)_(patch_)?count$/i.test(k) || /^missing_(critical|important|moderate|low)/i.test(k))
      .map(([, v]) => num(v) ?? 0);
    if (parts.length) missing = parts.reduce((a, b) => a + b, 0);
  }
  const critical = num(pick(r, 'critical_patch_count', 'critical_count', 'missing_critical_patches', 'critical_patches'));
  const health = str(pick(r, 'resource_health_status', 'health_status', 'system_health'));
  return { missing, critical, health };
}

export async function collectManageEngineVms(cfg: ManageEngineVmConfig, opts: CollectOptions): Promise<CollectResult> {
  const auth = await manageEngineAuthHeader(cfg, opts);
  const warnings: string[] = [];
  const { rows: computers, truncated } = await readList(cfg, auth, '/api/1.4/som/computers', ['computers', 'computer_list', 'data'], opts);
  let partial = truncated;
  if (truncated) warnings.push('ManageEngine: the paging of the computer list did not end cleanly – the list may be incomplete');
  if (!computers.length) {
    partial = true;
    warnings.push('ManageEngine: the computer list is empty – does the user / token see all remote offices?');
  }

  const patches = new Map<string, Record<string, unknown>>();
  if (cfg.patchStatus) {
    try {
      const { rows: systems } = await readList(cfg, auth, '/api/1.4/patch/allsystems', ['allsystems', 'systems', 'computers', 'data'], opts);
      for (const s of systems) {
        const id = str(pick(s, 'resource_id', 'resourceid', 'computer_id'));
        const nm = str(pick(s, 'resource_name', 'computer_name', 'name'));
        if (id) patches.set(`id:${id}`, s);
        if (nm) patches.set(`name:${nm.toLowerCase()}`, s);
      }
      if (systems.length && systems.every((s) => patchInfo(s).missing === null))
        warnings.push(`ManageEngine: patch status without a known "missing patches" field (fields: ${Object.keys(systems[0]).slice(0, 15).join(', ')})`);
    } catch (err) {
      warnings.push(`ManageEngine: patch status could not be read (${(err as Error).message})`);
    }
  }

  const missing: Record<string, number> = {};
  const count = (f: string) => (missing[f] = (missing[f] ?? 0) + 1);
  const stale = opts.settings.staleDays;
  const found: VmFinding[] = [];
  for (const c of computers) {
    const id = str(pick(c, 'resource_id', 'resourceid', 'computer_id', 'id'));
    const name = str(pick(c, 'resource_name', 'computer_name', 'name', 'machine_name', 'full_name'));
    if (!name) {
      count('resource_name');
      continue;
    }
    const fqdn = str(pick(c, 'fqdn_name', 'full_name', 'dns_name', 'fqdn'));
    const lastContact = toIso(pick(c, 'agent_last_contact_time', 'last_contact_time', 'agent_last_contact', 'last_sync_time'));
    if (!lastContact) count('agent_last_contact_time');
    const os = str(pick(c, 'os_name', 'osname', 'os', 'operating_system'));
    if (!os) count('os_name');
    const ip = str(pick(c, 'ip_address', 'ipaddress', 'ip'))?.split(/[,; ]/)[0] ?? null;
    const p = (id && patches.get(`id:${id}`)) || patches.get(`name:${name.toLowerCase()}`) || null;
    const pi = p ? patchInfo(p) : null;
    const contactDays = daysAgo(lastContact);
    const silent = contactDays !== null && contactDays > stale;
    const model = str(pick(c, 'model', 'computer_model', 'system_model'));
    const manufacturer = str(pick(c, 'manufacturer', 'computer_manufacturer', 'system_manufacturer'));
    const hw = platformFromHardware([manufacturer, model], opts.settings.platformRules);
    found.push({
      key: id ? `id:${id}` : `name:${name.toLowerCase()}`,
      name: name.split('.')[0],
      category: 'patch',
      fqdn: fqdn?.includes('.') ? fqdn.toLowerCase() : null,
      os,
      ip,
      platform: hw?.platform ?? null,
      virtual: hw ? hw.virtual : null,
      last_activity: lastContact,
      health: silent ? 'warn' : pi?.critical ? 'warn' : 'ok',
      stale: silent,
      health_note: silent ? `Agent last contact ${ago(lastContact)}` : pi?.critical ? `${pi.critical} critical patch(es) missing` : null,
      url: trimUrl(cfg.baseUrl),
      facts: [
        ['Agent last contact', lastContact ? `${fmtDay(lastContact)} (${ago(lastContact)})` : '–'],
        ['Missing patches', pi ? `${pi.missing ?? '–'}${pi.critical ? ` (${pi.critical} critical)` : ''}` : cfg.patchStatus ? '–' : 'not read'],
        ['Patch health', pi?.health ?? '–'],
        ['Reported OS', os ?? '–'],
        ['Domain', str(pick(c, 'domain_netbios_name', 'domain_name', 'domain')) ?? '–'],
        ...(manufacturer || model ? ([['Hardware', [manufacturer, model].filter(Boolean).join(' · ')]] as [string, string][]) : []),
      ],
      raw: p ? { computer: c, patch: p } : c,
    });
  }
  for (const [f, n] of Object.entries(missing)) warnings.push(`ManageEngine: field "${f}" missing on ${n} of ${computers.length} computers`);
  return { found, warnings, partial };
}
