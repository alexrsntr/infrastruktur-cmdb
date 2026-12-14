import { ClientSecretCredential, ManagedIdentityCredential, type TokenCredential } from '@azure/identity';
import { platformFromHardware, type AzureVmConfig, type VmFinding, type VmSourceSecrets } from '../../../shared/vms';
import { defaultHttp, excerpt, VmSourceError } from '../http';
import { ago, fmtDay, num, pick, str, toIso, type CollectOptions, type CollectResult } from './types';

export const ARM = 'https://management.azure.com';
export const RESOURCE_GRAPH_URL = `${ARM}/providers/Microsoft.ResourceGraph/resources?api-version=2022-10-01`;
const SCOPE = 'https://management.azure.com/.default';

export const ARC_QUERY = `resources
| where type =~ 'microsoft.hybridcompute/machines'
| project id, name, location, resourceGroup, subscriptionId, tags, properties`;

export const VM_QUERY = `resources
| where type =~ 'microsoft.compute/virtualmachines'
| project id, name, location, resourceGroup, subscriptionId, tags, properties`;

export const NIC_QUERY = `resources
| where type =~ 'microsoft.network/networkinterfaces'
| where isnotempty(properties.virtualMachine.id)
| mv-expand ipc = properties.ipConfigurations
| project vmId = tolower(tostring(properties.virtualMachine.id)), ip = tostring(ipc.properties.privateIPAddress), isPrimary = tobool(ipc.properties.primary)`;

/** Token for Azure Resource Manager: managed identity (App Service) or app registration with secret */
export async function defaultAzureToken(cfg: AzureVmConfig, secrets: VmSourceSecrets): Promise<string> {
  let credential: TokenCredential;
  if (cfg.auth === 'client_secret') {
    if (!cfg.tenantId || !cfg.clientId || !secrets.clientSecret) throw new VmSourceError('Tenant ID, client ID and client secret are needed', 'auth', 'Enter the app registration (tenant, client ID, secret) or switch to the managed identity');
    credential = new ClientSecretCredential(cfg.tenantId, cfg.clientId, secrets.clientSecret);
  } else {
    credential = new ManagedIdentityCredential(cfg.managedIdentityClientId ? { clientId: cfg.managedIdentityClientId } : undefined);
  }
  try {
    const token = await credential.getToken(SCOPE);
    if (!token?.token) throw new Error('No token received');
    return token.token;
  } catch (err) {
    throw new VmSourceError(`Azure sign-in: ${(err as Error).message.split('\n')[0]}`, 'auth', azureAuthHint(err, cfg));
  }
}

export function azureAuthHint(err: unknown, cfg: Pick<AzureVmConfig, 'auth'>): string {
  const msg = String((err as Error)?.message ?? err);
  if (/AADSTS7000215|AADSTS7000222|invalid_client/i.test(msg)) return 'The client secret is wrong or expired – create a new secret in the app registration';
  if (/AADSTS700016/i.test(msg)) return 'The client ID is not known in this tenant – check client ID and tenant ID';
  if (/AADSTS90002|AADSTS900023/i.test(msg)) return 'The tenant ID is wrong';
  if (/ManagedIdentityCredential|IMDS|managed identity|IDENTITY_ENDPOINT/i.test(msg) || cfg.auth === 'managed_identity')
    return 'No managed identity available: turn on the system-assigned identity of the web app (Identity → Status: On). Outside Azure (e.g. a local test) use an app registration with client secret instead.';
  return 'Check the Azure sign-in data of the source';
}

interface GraphResponse {
  data?: Record<string, unknown>[];
  $skipToken?: string;
  totalRecords?: number;
  error?: { code?: string; message?: string };
}

async function resourceGraph(cfg: AzureVmConfig, token: string, query: string, opts: CollectOptions): Promise<{ rows: Record<string, unknown>[]; truncated: boolean }> {
  const http = opts.deps.http ?? defaultHttp;
  const out: Record<string, unknown>[] = [];
  let skipToken: string | undefined;
  for (let page = 0; page < 200; page++) {
    const body = {
      query,
      ...(cfg.subscriptions?.length ? { subscriptions: cfg.subscriptions } : {}),
      options: { resultFormat: 'objectArray', $top: 1000, ...(skipToken ? { $skipToken: skipToken } : {}) },
    };
    let res;
    try {
      res = await http({ url: RESOURCE_GRAPH_URL, method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body), timeoutMs: 60_000 });
    } catch (err) {
      throw new VmSourceError(`Azure Resource Graph: ${(err as Error).message}`, 'query', 'management.azure.com must be reachable (outbound HTTPS 443)');
    }
    let json: GraphResponse = {};
    try {
      json = JSON.parse(res.text) as GraphResponse;
    } catch {
      if (res.status < 400) throw new VmSourceError(`Azure Resource Graph: the answer is not JSON (HTTP ${res.status})`, 'query', null, res.status);
    }
    if (res.status === 401) throw new VmSourceError(`Azure Resource Graph: HTTP 401 ${json.error?.message ?? ''}`.trim(), 'auth', 'The token was rejected – check tenant and identity', 401);
    if (res.status === 429) throw new VmSourceError('Azure Resource Graph: too many requests (HTTP 429)', 'query', 'Azure throttles the queries – the next scheduled run will try again', 429);
    if (res.status === 403 || json.error?.code === 'AuthorizationFailed')
      throw new VmSourceError(`Azure Resource Graph: no permission (${json.error?.code ?? res.status})`, 'query', 'Assign the role "Reader" to the identity on the subscriptions or on the management group that contains them', res.status);
    if (res.status >= 400) throw new VmSourceError(`Azure Resource Graph: HTTP ${res.status} ${json.error?.message ?? excerpt(res.text)}`, 'query', null, res.status);
    if (!Array.isArray(json.data)) throw new VmSourceError('Azure Resource Graph: unexpected answer (no data list)', 'query', null, res.status);
    out.push(...json.data);
    skipToken = json.$skipToken;
    if (!skipToken || opts.probe) return { rows: out, truncated: false };
  }
  return { rows: out, truncated: true };
}

const props = (r: Record<string, unknown>) => (r.properties ?? {}) as Record<string, unknown>;

export function mapArc(r: Record<string, unknown>, opts: CollectOptions, missing: Record<string, number>): VmFinding {
  const p = props(r);
  const det = (p.detectedProperties ?? {}) as Record<string, unknown>;
  const manufacturer = str(pick(det, 'manufacturer'));
  const model = str(pick(det, 'model'));
  const cloud = str(pick(det, 'cloudprovider', 'cloudProvider'));
  if (!manufacturer && !model) missing['detectedProperties.manufacturer/model'] = (missing['detectedProperties.manufacturer/model'] ?? 0) + 1;
  const hw = platformFromHardware([cloud && cloud !== 'N/A' ? cloud : null, manufacturer, model], opts.settings.platformRules);
  const status = str(p.status);
  const connected = status?.toLowerCase() === 'connected';
  const since = toIso(p.lastStatusChange);
  const computerName = str(pick(p, 'osProfile.computerName', 'machineFqdn', 'dnsFqdn')) ?? str(r.name) ?? '';
  const fqdn = str(pick(p, 'machineFqdn', 'dnsFqdn', 'adFqdn'));
  const nicsRaw = pick(p, 'networkProfile.networkInterfaces');
  const nics = Array.isArray(nicsRaw) ? (nicsRaw as Record<string, unknown>[]) : [];
  const ip =
    nics
      .flatMap((n) => (Array.isArray(n?.ipAddresses) ? (n.ipAddresses as Record<string, unknown>[]) : []).map((a) => str(a?.address)))
      .find((a) => a && /^\d{1,3}(\.\d{1,3}){3}$/.test(a) && !a.startsWith('169.254.') && !a.startsWith('127.')) ?? null;
  const cores = num(pick(det, 'logicalCoreCount', 'coreCount', 'processorCount'));
  const ramGb = num(pick(det, 'totalPhysicalMemoryInGigabytes')) ?? (num(pick(det, 'totalPhysicalMemoryInBytes')) ? Math.round(num(pick(det, 'totalPhysicalMemoryInBytes'))! / 1024 ** 3) : null);
  const os = str(pick(p, 'osSku', 'osName')) ?? null;
  const id = String(r.id ?? '');
  return {
    key: id.toLowerCase() || computerName,
    name: computerName.split('.')[0],
    category: 'arc',
    fqdn: fqdn?.toLowerCase() ?? null,
    os,
    ip,
    platform: hw?.platform ?? null,
    virtual: hw ? hw.virtual : null,
    vcpu: cores,
    ram_gb: ramGb,
    cloud_id: null,
    power: connected ? 'on' : status ? 'off' : null,
    health: connected ? 'ok' : 'warn',
    stale: !connected && (!since || Date.now() - Date.parse(since) > opts.settings.staleDays * 86_400_000),
    health_note: connected ? null : `${status ?? 'Unknown status'}${since ? ` since ${fmtDay(since)} (${ago(since)})` : ''}`,
    last_activity: connected ? new Date().toISOString() : since,
    url: id ? `https://portal.azure.com/#@/resource${id}` : null,
    facts: [
      ['Status', `${status ?? '–'}${since ? ` since ${fmtDay(since)}` : ''}`],
      ['Hardware', [manufacturer, model].filter(Boolean).join(' · ') || '–'],
      ['Platform', hw ? `${hw.platform}${hw.virtual ? '' : ' (physical)'}` : 'unknown'],
      ['Cores / RAM', `${cores ?? '–'} / ${ramGb ? `${ramGb} GB` : '–'}`],
      ['Agent version', str(p.agentVersion) ?? '–'],
      ['Resource group', `${str(r.resourceGroup) ?? '–'} (${str(r.location) ?? '–'})`],
    ],
    raw: r,
  };
}

export function mapAzureVm(r: Record<string, unknown>, ips: Map<string, string>): VmFinding {
  const p = props(r);
  const id = String(r.id ?? '');
  const computerName = str(pick(p, 'osProfile.computerName')) ?? str(r.name) ?? '';
  const powerCode = str(pick(p, 'extended.instanceView.powerState.code'));
  const power = powerCode ? (/running/i.test(powerCode) ? 'on' : 'off') : null;
  const powerLabel = str(pick(p, 'extended.instanceView.powerState.displayStatus')) ?? powerCode?.replace('PowerState/', '') ?? '–';
  const os =
    str(pick(p, 'extended.instanceView.osName')) ??
    [str(pick(p, 'storageProfile.imageReference.offer')), str(pick(p, 'storageProfile.imageReference.sku'))].filter(Boolean).join(' ') ??
    str(pick(p, 'storageProfile.osDisk.osType'));
  return {
    key: id.toLowerCase() || computerName,
    name: computerName.split('.')[0],
    category: 'azure',
    os: os || str(pick(p, 'storageProfile.osDisk.osType')),
    ip: ips.get(id.toLowerCase()) ?? null,
    platform: 'Azure',
    virtual: true,
    cloud_id: id.toLowerCase() || null,
    power,
    health: 'ok',
    health_note: null,
    last_activity: power === 'on' ? new Date().toISOString() : null,
    url: id ? `https://portal.azure.com/#@/resource${id}` : null,
    facts: [
      ['Size', str(pick(p, 'hardwareProfile.vmSize')) ?? '–'],
      ['Power state', powerLabel],
      ['Region', str(r.location) ?? '–'],
      ['Resource group', str(r.resourceGroup) ?? '–'],
      ['Subscription', str(r.subscriptionId) ?? '–'],
    ],
    raw: r,
  };
}

export async function collectAzureVms(cfg: AzureVmConfig, opts: CollectOptions): Promise<CollectResult> {
  const token = await (opts.deps.azureToken ?? defaultAzureToken)(cfg, opts.secrets);
  const found: VmFinding[] = [];
  const warnings: string[] = [];
  const missing: Record<string, number> = {};
  let partial = false;
  if (cfg.includeArc) {
    const { rows: arc, truncated } = await resourceGraph(cfg, token, ARC_QUERY, opts);
    found.push(...arc.map((r) => mapArc(r, opts, missing)));
    if (!arc.length) {
      partial = true;
      warnings.push('Azure Arc: no Arc-enabled servers visible – does the identity have "Reader" on the subscriptions with the Arc resources?');
    }
    if (truncated) {
      partial = true;
      warnings.push('Azure Arc: more than 200 000 machines – the list was cut off');
    }
  }
  if (cfg.includeAzureVms) {
    const { rows: vms, truncated } = await resourceGraph(cfg, token, VM_QUERY, opts);
    if (truncated) partial = true;
    const ips = new Map<string, string>();
    if (vms.length) {
      try {
        const { rows: nics } = await resourceGraph(cfg, token, NIC_QUERY, { ...opts, probe: false });
        for (const n of nics) {
          const vmId = str(n.vmId);
          const ip = str(n.ip);
          if (vmId && ip && (!ips.has(vmId) || n.isPrimary === true)) ips.set(vmId, ip);
        }
      } catch (err) {
        warnings.push(`Azure: IP addresses could not be read (${(err as Error).message})`);
      }
    }
    found.push(...vms.map((r) => mapAzureVm(r, ips)));
  }
  for (const [field, n] of Object.entries(missing)) warnings.push(`Azure Arc: ${field} missing on ${n} machine(s) – their platform stays unknown`);
  return { found: found.filter((f) => f.name), warnings, partial };
}
