import { RUBRIK_OBJECT_TYPE_META, type RubrikObjectType, type RubrikVmConfig, type VmFinding } from '../../../shared/vms';
import { defaultHttp, excerpt, networkHint, parseJson, VmSourceError, type HttpResponse } from '../http';
import { ago, fmtDay, str, toIso, type CollectOptions, type CollectResult } from './types';
import { trimUrl } from './manageengine';

/**
 * Rubrik Security Cloud: service account → /api/client_token → GraphQL /api/graphql.
 * One query per object type. If the schema differs (fields renamed), a minimal query is tried;
 * if a type still fails, the run continues with a warning.
 */

const ROOT: Record<RubrikObjectType, string> = {
  vsphere: 'vSphereVmNewConnection',
  hyperv: 'hypervVirtualMachines',
  azure: 'azureNativeVirtualMachines',
  gcp: 'gcpNativeGceInstances',
  nutanix: 'nutanixVms',
};

const FULL_FIELDS = 'id name isRelic effectiveSlaDomain { name } newestSnapshot { date }';
const MINIMAL_FIELDS = 'id name';
/**
 * Where the object lives (Rubrik cluster, vCenter / SCVMM / cluster / host). Explains why one VM is found twice
 * (e.g. a Hyper-V replica, or a host that is registered twice). Only objects of a Rubrik cluster have these fields;
 * if the schema does not know them, the query without them is used – no warning.
 */
const LOCATION_FIELDS = 'cluster { name } physicalPath { name }';
const WITH_LOCATION: RubrikObjectType[] = ['vsphere', 'hyperv', 'nutanix'];

export function rubrikQuery(type: RubrikObjectType, fields: string, pageSize = 500): string {
  return `query CmdbVms($after: String) { ${ROOT[type]}(first: ${pageSize}, after: $after) { pageInfo { hasNextPage endCursor } edges { node { ${fields} } } } }`;
}

export async function rubrikToken(cfg: RubrikVmConfig, opts: CollectOptions): Promise<string> {
  const http = opts.deps.http ?? defaultHttp;
  const clientId = cfg.clientId;
  if (!clientId || !opts.secrets.clientSecret) throw new VmSourceError('Client ID and client secret of the service account are needed', 'auth', 'Create a service account in Rubrik Security Cloud (Settings → Users → Service accounts) with a read-only role');
  let res: HttpResponse;
  try {
    res = await http({
      url: `${trimUrl(cfg.url)}/api/client_token`,
      method: 'POST',
      ca: cfg.caPem,
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: clientId, client_secret: opts.secrets.clientSecret, grant_type: 'client_credentials' }),
    });
  } catch (err) {
    throw new VmSourceError(`Rubrik sign-in: ${(err as Error).message}`, 'auth', networkHint(err) ?? `${cfg.url} must be reachable (outbound HTTPS)`);
  }
  if (res.status === 401 || res.status === 403 || res.status === 400)
    throw new VmSourceError(`Rubrik sign-in failed (HTTP ${res.status})`, 'auth', 'Client ID or secret is wrong, the secret was rotated or the service account was deleted', res.status);
  if (res.status >= 400) throw new VmSourceError(`Rubrik sign-in: HTTP ${res.status} ${excerpt(res.text)}`, 'auth', 'Check the URL – https://<organisation>.my.rubrik.com', res.status);
  const json = parseJson<{ access_token?: string }>(res, 'Rubrik sign-in');
  if (!json.access_token) throw new VmSourceError('Rubrik sign-in: no access token in the answer', 'auth', 'Check the URL – https://<organisation>.my.rubrik.com');
  return json.access_token;
}

interface GqlPage {
  data?: Record<string, { pageInfo?: { hasNextPage?: boolean; endCursor?: string }; edges?: { node: Record<string, unknown> }[] } | null>;
  errors?: { message?: string }[];
}

async function readType(cfg: RubrikVmConfig, token: string, type: RubrikObjectType, fields: string, opts: CollectOptions): Promise<Record<string, unknown>[]> {
  const http = opts.deps.http ?? defaultHttp;
  const out: Record<string, unknown>[] = [];
  let after: string | null = null;
  for (let page = 0; page < 400; page++) {
    let res: HttpResponse;
    try {
      res = await http({
        url: `${trimUrl(cfg.url)}/api/graphql`,
        method: 'POST',
        ca: cfg.caPem,
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify({ query: rubrikQuery(type, fields, opts.probe ? 50 : 500), variables: { after } }),
        timeoutMs: 90_000,
      });
    } catch (err) {
      throw new VmSourceError(`Rubrik: ${(err as Error).message}`, 'query', networkHint(err));
    }
    if (res.status === 401) throw new VmSourceError('Rubrik: token rejected (HTTP 401)', 'auth', 'The service account session expired or was revoked', 401);
    const json = parseJson<GqlPage>(res, 'Rubrik');
    if (json.errors?.length) throw new Error(json.errors.map((e) => e.message).join('; '));
    if (res.status >= 400) throw new Error(`HTTP ${res.status} ${excerpt(res.text)}`);
    const conn = json.data?.[ROOT[type]];
    if (!conn) throw new Error(`no ${ROOT[type]} in the answer`);
    out.push(...(conn.edges ?? []).map((e) => e.node));
    after = conn.pageInfo?.endCursor ?? null;
    if (!conn.pageInfo?.hasNextPage || !after || opts.probe) break;
  }
  return out;
}

const UNPROTECTED = /^(unprotected|do[_ ]?not[_ ]?protect|none|inherit)$/i;

export function mapRubrik(type: RubrikObjectType, n: Record<string, unknown>, maxAgeHours: number, baseUrl: string): VmFinding {
  const name = str(n.name) ?? str(n.nativeName) ?? '';
  const sla = str((n.effectiveSlaDomain as Record<string, unknown> | undefined)?.name);
  const snap = toIso((n.newestSnapshot as Record<string, unknown> | undefined)?.date);
  const relic = n.isRelic === true;
  const hasSlaField = 'effectiveSlaDomain' in n;
  const protectedBySla = !!sla && !UNPROTECTED.test(sla);
  const ageHours = snap ? (Date.now() - Date.parse(snap)) / 3_600_000 : null;
  let health: VmFinding['health'] = 'ok';
  let note: string | null = null;
  if (relic) {
    health = 'bad';
    note = 'Relic – the VM no longer exists, only its snapshots';
  } else if (hasSlaField && !protectedBySla) {
    health = 'bad';
    note = 'Not protected – no SLA domain assigned';
  } else if (hasSlaField && !snap) {
    health = 'warn';
    note = 'No snapshot yet';
  } else if (ageHours !== null && ageHours > maxAgeHours) {
    health = 'warn';
    note = `Last snapshot ${ago(snap)}`;
  }
  const meta = RUBRIK_OBJECT_TYPE_META[type];
  const cluster = str((n.cluster as Record<string, unknown> | undefined)?.name);
  const path = (Array.isArray(n.physicalPath) ? (n.physicalPath as Record<string, unknown>[]) : [])
    .map((p) => str(p?.name))
    .filter((p): p is string => !!p);
  if (path.length && path[path.length - 1].toLowerCase() === name.trim().toLowerCase()) path.pop();
  return {
    key: `${type}:${String(n.id ?? name)}`,
    name: name.trim(),
    category: 'backup',
    platform: meta.platform,
    virtual: true,
    relic,
    stale: relic,
    health,
    health_note: note,
    url: trimUrl(baseUrl),
    facts: [
      ['Object type', meta.label.replace(/s$/, '')],
      ['SLA domain', sla ?? (hasSlaField ? 'none' : '–')],
      ['Last snapshot', snap ? `${fmtDay(snap)} (${ago(snap)})` : '–'],
      ...(path.length ? ([['Location', path.join(' › ')]] as [string, string][]) : []),
      ...(cluster && !path.some((p) => p.toLowerCase() === cluster.toLowerCase()) ? ([['Rubrik cluster', cluster]] as [string, string][]) : []),
      ...(relic ? ([['Relic', 'yes – VM deleted']] as [string, string][]) : []),
    ],
    raw: n,
  };
}

export async function collectRubrikVms(cfg: RubrikVmConfig, opts: CollectOptions): Promise<CollectResult> {
  const token = await rubrikToken(cfg, opts);
  const found: VmFinding[] = [];
  const warnings: string[] = [];
  const types = cfg.objectTypes?.length ? cfg.objectTypes : (['vsphere', 'hyperv', 'azure', 'gcp'] as RubrikObjectType[]);
  let ok = 0;
  let partial = false;
  for (const type of types) {
    let nodes: Record<string, unknown>[] | null = null;
    let fullError: unknown = null;
    for (const fields of WITH_LOCATION.includes(type) ? [`${FULL_FIELDS} ${LOCATION_FIELDS}`, FULL_FIELDS] : [FULL_FIELDS]) {
      try {
        nodes = await readType(cfg, token, type, fields, opts);
        break;
      } catch (err) {
        if (err instanceof VmSourceError) throw err;
        fullError = err;
      }
    }
    if (!nodes) {
      const err = fullError;
      try {
        nodes = await readType(cfg, token, type, MINIMAL_FIELDS, opts);
        warnings.push(`Rubrik ${RUBRIK_OBJECT_TYPE_META[type].label}: SLA / snapshot fields not available (${(err as Error).message.slice(0, 200)}) – only names were read`);
      } catch (err2) {
        if (err2 instanceof VmSourceError) throw err2;
        warnings.push(`Rubrik ${RUBRIK_OBJECT_TYPE_META[type].label}: could not be read (${(err2 as Error).message.slice(0, 200)}) – untick this object type if you do not use it`);
        partial = true;
      }
    }
    if (nodes) {
      ok++;
      found.push(...nodes.map((n) => mapRubrik(type, n, opts.settings.backupMaxAgeHours, cfg.url)).filter((f) => f.name));
    }
  }
  if (!ok && types.length) throw new VmSourceError(`Rubrik: none of the object types could be read – ${warnings.join(' | ')}`.slice(0, 900), 'query', 'The service account role probably cannot read these objects, or the GraphQL schema differs – see the warnings', null);
  return { found, warnings, partial };
}
