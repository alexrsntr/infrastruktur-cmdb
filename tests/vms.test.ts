import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import type { Config } from '../server/config';
import type { LdapClientLike } from '../server/discovery/ad';
import { ldapHint, ouPath } from '../server/vms/connectors/ad';
import { RESOURCE_GRAPH_URL } from '../server/vms/connectors/azure';
import { collectRubrikVms, mapRubrik } from '../server/vms/connectors/rubrik';
import { checkmkSite, mapCheckmk } from '../server/vms/connectors/checkmk';
import { curveAverage, diskOf, parsePerfData, ramOf } from '../server/vms/connectors/checkmkDetails';
import { tlsTrustOptions, type HttpRequest, type HttpResponse } from '../server/vms/http';
import type { NetProbe } from '../server/vms/check';
import { applyIgnoreRulesIfChanged, runDueVmSources, type VmDeps } from '../server/vms/service';
import { MergeContext, mergeFindings } from '../server/vms/merge';
import { withTransaction } from '../server/db/pool';
import { vmChips } from '../server/routes/vms';
import { DEFAULT_VM_SETTINGS, looksLikeVm, matchIgnoreRule, normalizeVmName, platformFromHardware, type VmIdleSource, type VmListResponse, type VmObservation, type VmSource } from '../shared/vms';
import { login, setupTestApp, type Session } from './helpers';

let app: Express;
let pool: Pool;
let config: Config;
let admin: Session;
let editor: Session;
let viewer: Session;
let operator: Session;
const plants: Record<string, string> = {};

const filetime = (daysBack: number) => String((BigInt(Date.now() - daysBack * 86_400_000) + 11_644_473_600_000n) * 10_000n);
const iso = (daysBack: number) => new Date(Date.now() - daysBack * 86_400_000).toISOString();

// ---------------------------------------------------------------------------- fake Active Directory (two domains)

const adEntries: Record<string, Record<string, unknown>[]> = {
  'DC=corp,DC=example,DC=com': [
    { cn: 'MUCVMSQL02', dNSHostName: 'mucvmsql02.corp.example.com', operatingSystem: 'Windows Server 2019 Datacenter', objectGUID: Buffer.from('01'.repeat(16), 'hex'), lastLogonTimestamp: filetime(2), distinguishedName: 'CN=MUCVMSQL02,OU=Production,OU=MUC,OU=Servers,DC=corp,DC=example,DC=com' },
    { cn: 'MUCVMMES01', dNSHostName: 'mucvmmes01.corp.example.com', operatingSystem: 'Windows Server 2022 Datacenter', objectGUID: Buffer.from('02'.repeat(16), 'hex'), lastLogonTimestamp: filetime(1), distinguishedName: 'CN=MUCVMMES01,OU=MUC,DC=corp,DC=example,DC=com' },
    { cn: 'PRGVMPRT01', dNSHostName: 'prgvmprt01.corp.example.com', operatingSystem: 'Windows Server 2019 Standard', objectGUID: Buffer.from('03'.repeat(16), 'hex'), lastLogonTimestamp: filetime(200) },
    // documented by hand before (seed), name without "VM" → linked by name
    { cn: 'MUC-dc01', dNSHostName: 'muc-dc01.example.local', operatingSystem: 'Windows Server 2022 Standard', objectGUID: Buffer.from('04'.repeat(16), 'hex'), lastLogonTimestamp: filetime(1) },
    // physical server documented in the CMDB → linked to the server
    { cn: 'MUC-esx01', dNSHostName: 'muc-esx01.example.local', operatingSystem: 'Windows Server 2022 Datacenter', objectGUID: Buffer.from('05'.repeat(16), 'hex'), lastLogonTimestamp: filetime(1) },
    // physical, unknown → skipped
    { cn: 'MUCHVHOST09', dNSHostName: 'muchvhost09.corp.example.com', operatingSystem: 'Windows Server 2022 Datacenter', objectGUID: Buffer.from('06'.repeat(16), 'hex'), lastLogonTimestamp: filetime(1) },
    // unknown location code → review
    { cn: 'XQZVMAPP01', dNSHostName: 'xqzvmapp01.corp.example.com', operatingSystem: 'Windows Server 2022 Standard', objectGUID: Buffer.from('07'.repeat(16), 'hex'), lastLogonTimestamp: filetime(3) },
  ],
  'DC=plant,DC=example,DC=local': [
    { cn: 'MUCVMSQL02', dNSHostName: 'mucvmsql02.plant.example.local', operatingSystem: 'Windows Server 2016 Standard', objectGUID: Buffer.from('11'.repeat(16), 'hex'), lastLogonTimestamp: filetime(5) },
  ],
};
const fakeLdap = (): LdapClientLike => ({
  bind: async (_dn, pw) => {
    if (pw !== 'ad-pw') throw Object.assign(new Error('80090308: LdapErr: DSID-0C09044E, comment: AcceptSecurityContext error, data 52e'), { code: 49, name: 'InvalidCredentialsError' });
  },
  search: async (base) => ({ searchEntries: adEntries[base] ?? [] }),
  unbind: async () => undefined,
});

// ---------------------------------------------------------------------------- fake HTTP (Azure Resource Graph, Zoho / ManageEngine, Rubrik)

const calls: HttpRequest[] = [];
const ok = (body: unknown, status = 200): HttpResponse => ({ status, headers: {}, text: JSON.stringify(body) });
const arcMachine = (name: string, extra: Record<string, unknown> = {}, det: Record<string, unknown> = { manufacturer: 'VMware, Inc.', model: 'VMware7,1', logicalCoreCount: '4', totalPhysicalMemoryInGigabytes: '16' }) => ({
  id: `/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/rg-arc/providers/Microsoft.HybridCompute/machines/${name}`,
  name,
  location: 'westeurope',
  resourceGroup: 'rg-arc',
  subscriptionId: '00000000-0000-0000-0000-000000000001',
  properties: {
    status: 'Connected',
    lastStatusChange: iso(10),
    agentVersion: '1.48',
    osSku: 'Windows Server 2022 Datacenter',
    machineFqdn: `${name.toLowerCase()}.corp.example.com`,
    osProfile: { computerName: name },
    detectedProperties: det,
    networkProfile: { networkInterfaces: [{ ipAddresses: [{ address: '169.254.1.1' }, { address: '10.10.20.31' }] }] },
    ...extra,
  },
});
const state = { zohoRefresh: 'refresh-ok', azureForbidden: false, cmkOld: false, cmkNoMetrics: false, cmkSlowMs: 0 };
const CMK_BASE = 'https://cmk.corp.example.com/prod/check_mk/api/1.0';
const cmkSvc = (description: string, perf_data: string, plugin_output = '') => ({ domainType: 'service', id: description, extensions: { description, perf_data, plugin_output, state: 0 } });
const CMK_API = 'https://cmk.corp.example.com/prod/check_mk/api/1.0/domain-types/host/collections/all?';
const cmkHost = (id: string, ext: Record<string, unknown>) => ({ domainType: 'host', id, title: id, links: [], members: {}, extensions: { name: id, has_been_checked: 1, ...ext } });

async function fakeHttp(req: HttpRequest): Promise<HttpResponse> {
  calls.push(req);
  const body = req.body ? (() => { try { return JSON.parse(req.body!); } catch { return req.body; } })() : null;
  if (req.url === RESOURCE_GRAPH_URL) {
    if (state.azureForbidden) return ok({ error: { code: 'AuthorizationFailed', message: 'no access' } }, 403);
    const q = String(body.query);
    if (q.includes('hybridcompute')) {
      if (!body.options.$skipToken)
        return ok({
          data: [
            arcMachine('MUCVMSQL02'),
            arcMachine('MUCVMMES01', { status: 'Disconnected', lastStatusChange: iso(9) }),
            arcMachine('HAMVMFS01', {}, { manufacturer: 'Microsoft Corporation', model: 'Virtual Machine', logicalCoreCount: '2', totalPhysicalMemoryInGigabytes: '8' }),
            arcMachine('CGNHV03', {}, { manufacturer: 'HPE', model: 'ProLiant DL380 Gen11' }),
          ],
          $skipToken: 'page2',
        });
      return ok({ data: [arcMachine('SINVMAPP03', {}, {})] });
    }
    if (q.includes('compute/virtualmachines'))
      return ok({
        data: [
          {
            id: '/subscriptions/00000000-0000-0000-0000-000000000002/resourceGroups/rg-erp/providers/Microsoft.Compute/virtualMachines/MUCVMAZ01',
            name: 'MUCVMAZ01',
            location: 'westeurope',
            resourceGroup: 'rg-erp',
            subscriptionId: '00000000-0000-0000-0000-000000000002',
            properties: { osProfile: { computerName: 'MUCVMAZ01' }, hardwareProfile: { vmSize: 'Standard_D4s_v5' }, extended: { instanceView: { powerState: { code: 'PowerState/running' }, osName: 'Windows Server 2022 Datacenter Azure Edition' } } },
          },
        ],
      });
    if (q.includes('networkinterfaces')) return ok({ data: [{ vmId: '/subscriptions/00000000-0000-0000-0000-000000000002/resourcegroups/rg-erp/providers/microsoft.compute/virtualmachines/mucvmaz01', ip: '10.20.4.11', isPrimary: true }] });
  }
  if (req.url === 'https://accounts.zoho.eu/oauth/v2/token') {
    const form = new URLSearchParams(req.body);
    return form.get('refresh_token') === state.zohoRefresh && form.get('client_secret') === 'zoho-secret' ? ok({ access_token: 'zoho-access' }) : ok({ error: 'invalid_code' });
  }
  if (req.url.startsWith('https://me.example.eu/api/1.4/')) {
    if (req.headers?.authorization !== 'Zoho-oauthtoken zoho-access') return ok({ status: 'error', error_code: '10002' }, 401);
    if (req.url.includes('/som/computers'))
      return ok({
        message_response: {
          computers: [
            { resource_id: 101, resource_name: 'MUCVMSQL02', fqdn_name: 'mucvmsql02.corp.example.com', ip_address: '10.10.20.31', os_name: 'Windows Server 2019 Datacenter', agent_last_contact_time: Date.now() - 3_600_000 },
            { resource_id: 102, resource_name: 'CGNVMMES01', os_name: 'Windows Server 2016 Standard', agent_last_contact_time: Date.now() - 60 * 86_400_000 },
            { resource_id: 103, resource_name: 'MUCVMMES01', os_name: 'Windows Server 2022 Datacenter', agent_last_contact_time: Date.now() - 7_200_000 },
          ],
          total: 3,
        },
        status: 'success',
      });
    if (req.url.includes('/patch/allsystems')) return ok({ message_response: { allsystems: [{ resource_id: 101, resource_name: 'MUCVMSQL02', missing_patches: 3, critical_patch_count: 1, resource_health_status: 'Vulnerable' }] }, status: 'success' });
  }
  if (req.url === 'https://acme.my.rubrik.com/api/client_token') return body.client_secret === 'rsc-secret' ? ok({ access_token: 'rsc-token' }) : ok({ message: 'unauthorized' }, 401);
  if (req.url === 'https://acme.my.rubrik.com/api/graphql') {
    const q = String(body.query);
    if (q.includes('vSphereVmNewConnection')) {
      const where = (cluster: string, ...path: string[]) => (q.includes('physicalPath') ? { cluster: { name: cluster }, physicalPath: path.map((name) => ({ name })) } : {});
      if (!body.variables.after)
        return ok({
          data: {
            vSphereVmNewConnection: {
              pageInfo: { hasNextPage: true, endCursor: 'c1' },
              edges: [
                { node: { id: 'v1', name: 'MUCVMMES01', isRelic: false, effectiveSlaDomain: { name: 'Gold' }, newestSnapshot: { date: iso(3) }, ...where('RBK-MUC', 'vcenter.corp.example.com', 'MUC', 'muc-esx01') } },
                { node: { id: 'v2', name: 'MUCVMMES01 (old)', isRelic: false, effectiveSlaDomain: { name: 'Bronze' }, newestSnapshot: { date: iso(1) } } },
              ],
            },
          },
        });
      return ok({
        data: {
          vSphereVmNewConnection: {
            pageInfo: { hasNextPage: false, endCursor: null },
            edges: [
              { node: { id: 'v3', name: 'MUCVMOLD01', isRelic: true, effectiveSlaDomain: { name: 'Gold' }, newestSnapshot: { date: iso(90) } } },
              { node: { id: 'v4', name: 'CHIVMDC02', isRelic: false, effectiveSlaDomain: { name: 'UNPROTECTED' }, newestSnapshot: null } },
              // the same VM a second time: a copy on the DR site that is backed up as well
              { node: { id: 'v5', name: 'MUCVMMES01', isRelic: false, effectiveSlaDomain: { name: 'Gold' }, newestSnapshot: { date: iso(4) }, ...where('RBK-DR', 'vcenter-dr.corp.example.com', 'DR', 'dr-esx01') } },
            ],
          },
        },
      });
    }
    if (q.includes('hypervVirtualMachines')) {
      if (q.includes('isRelic')) return ok({ errors: [{ message: 'Cannot query field "isRelic" on type "HypervVirtualMachine".' }] });
      return ok({ data: { hypervVirtualMachines: { pageInfo: { hasNextPage: false }, edges: [{ node: { id: 'h1', name: 'HAMVMFS01' } }] } } });
    }
    if (q.includes('azureNativeVirtualMachines')) return ok({ errors: [{ message: 'Cannot query field "azureNativeVirtualMachines" on type "Query".' }] });
    if (q.includes('gcpNativeGceInstances')) return ok({ data: { gcpNativeGceInstances: { pageInfo: { hasNextPage: false }, edges: [] } } });
  }
  if (req.url === `${CMK_BASE}/domain-types/host_config/collections/all?effective_attributes=true`) {
    if (req.headers?.authorization !== 'Bearer cmdb cmk-secret') return ok({ status: 401 }, 401);
    return ok({ value: [{ id: 'mucvmsql02.corp.example.com', extensions: { effective_attributes: { site: 'prod' } } }, { id: 'MUCVMMES01', extensions: { attributes: {}, effective_attributes: { site: 'remote1' } } }] });
  }
  if (req.url.startsWith(`${CMK_BASE}/objects/host/`)) {
    const host = decodeURIComponent(req.url.slice(`${CMK_BASE}/objects/host/`.length).split('/')[0]);
    if (state.cmkSlowMs) await new Promise((r) => setTimeout(r, state.cmkSlowMs));
    if (host === 'mucvmsql02.corp.example.com')
      return ok({
        value: [
          cmkSvc('CPU utilization', 'util=23.5;90;95;0;100 user=12;;;;', 'Total CPU: 23.50%'),
          cmkSvc('Memory', 'mem_used=8998000000;;;0;17179869184 mem_used_percent=52.37;80;90;0;100', 'RAM: 52.37% - 8.38 GiB of 16.0 GiB'),
          cmkSvc('Filesystem C:/', 'fs_used=46080;;;0;102400 fs_size=102400', 'Used: 45.00% - 45.0 GiB of 100 GiB'),
          cmkSvc('Filesystem D:/', 'fs_used=153600;;;0;204800 fs_size=204800 fs_used_percent=75'),
          cmkSvc('Uptime', 'uptime=12345', 'Up since …'),
        ],
      });
    if (host === 'MUCVMMES01') return ok({ value: [cmkSvc('CPU utilization', 'util=80;90;95;0;100'), cmkSvc('Memory', 'mem_used=4294967296;;;0;8589934592')] });
    if (host === 'mucvmcmk01') return ok({ title: 'Internal Server Error', status: 500 }, 500);
    return ok({ value: [] });
  }
  if (req.url === `${CMK_BASE}/domain-types/metric/actions/get/invoke`) {
    if (state.cmkNoMetrics) return ok({ title: 'Not Found', status: 404 }, 404);
    const b = body as { site: string; host_name: string; metric_id: string; reduce: string; time_range: { start: string } };
    if (b.reduce !== 'average' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d$/.test(b.time_range.start)) return ok({ title: 'Bad Request', status: 400 }, 400);
    const series: Record<string, number[]> = {
      'prod|mucvmsql02.corp.example.com|util': [10, 20, 30],
      'prod|mucvmsql02.corp.example.com|mem_used_percent': [60, 70],
      'remote1|MUCVMMES01|util': [50],
      'remote1|MUCVMMES01|mem_used': [4294967296, 4294967296],
    };
    const data = series[`${b.site}|${b.host_name}|${b.metric_id}`];
    return ok({ time_range: { start: b.time_range.start }, step: 1800, curves: data ? [{ title: b.metric_id, color: '#000', rrd_data: [...data, null] }] : [] });
  }
  if (req.url.startsWith(CMK_API)) {
    if (req.headers?.authorization !== 'Bearer cmdb cmk-secret') return ok({ title: 'Unauthorized', status: 401, detail: 'Wrong credentials' }, 401);
    if (state.cmkOld && req.url.includes('columns=filename')) return ok({ title: 'Bad request', status: 400, detail: "Unknown column 'filename'" }, 400);
    return ok({
      domainType: 'host',
      id: 'host',
      value: [
        cmkHost('mucvmsql02.corp.example.com', { address: '10.10.20.32', state: 0, last_state_change: Math.floor(Date.now() / 1000) - 40 * 86400, last_check: Math.floor(Date.now() / 1000) - 60, num_services_crit: 0, num_services_warn: 1, num_services_unknown: 0, labels: { 'cmk/os_family': 'windows', 'cmk/os_name': 'Microsoft Windows Server 2019 Datacenter' }, filename: '/wato/muc/servers/hosts.mk' }),
        cmkHost('MUCVMMES01', { address: '10.10.20.31', state: 1, last_state_change: Math.floor(Date.now() / 1000) - 3 * 86400, plugin_output: 'CRIT - 10.10.20.31: Host unreachable', num_services_crit: 1, labels: { 'cmk/vsphere_object': 'vm' }, filename: '/wato/hosts.mk' }),
        cmkHost('mucvmcmk01', { address: '10.10.20.77', state: 0, labels: { 'cmk/vsphere_object': 'vm', 'cmk/os_family': 'linux' } }),
        cmkHost('HAMVMPEND01', { address: '10.30.1.5', state: 0, has_been_checked: 0 }),
        cmkHost('muc-printer-07', { address: '10.10.99.7', state: 0 }),
      ],
    });
  }
  return ok({ error: `unexpected ${req.method ?? 'GET'} ${req.url}` }, 404);
}

/** a small CA certificate (test only) */
const TEST_CA = `-----BEGIN CERTIFICATE-----
MIIBiTCCAS+gAwIBAgIUeVWHgCiza1lkV7P/RkNR+Nsh8pUwCgYIKoZIzj0EAwIw
GjEYMBYGA1UEAwwPRXhhbXBsZSBUZXN0IENBMB4XDTI2MTIxNDEwMjAxM1oXDTM2
MTIxMTEwMjAxM1owGjEYMBYGA1UEAwwPRXhhbXBsZSBUZXN0IENBMFkwEwYHKoZI
zj0CAQYIKoZIzj0DAQcDQgAE4CtTGuD1ZEMlMUOOpUUmLQdJpgZv3j9PuDfEx1vk
Mv1ZmbQtTOt+JOFLyyIqnGk2U5RBOQwyhrP22Qt2O188FqNTMFEwHQYDVR0OBBYE
FKnW8x9Fk6mEa+Olwe+7fK5iCUBgMB8GA1UdIwQYMBaAFKnW8x9Fk6mEa+Olwe+7
fK5iCUBgMA8GA1UdEwEB/wQFMAMBAf8wCgYIKoZIzj0EAwIDSAAwRQIhALgZRnLi
UA3VKO6uegX2SI2awkd3WcSkM+RpfsbuepYyAiBjHJ7VLQC7ighmpAUYZ6N8fFpB
Q5oLqnRyFZlJpBzTfg==
-----END CERTIFICATE-----
`;
const TEST_CA_FP = 'D5:D8:9A:ED:BA:3D:18:1D:77:94:5D:AB:4D:E9:2B:2A:CA:A3:75:16:DF:75:B9:33:0B:D0:59:22:EA:4C:A0:D4';

const probe: NetProbe & { fail?: 'dns' | 'tcp' | 'tls' | 'altname' } = {
  async dns(host) {
    if (probe.fail === 'dns') throw Object.assign(new Error(`getaddrinfo ENOTFOUND ${host}`), { code: 'ENOTFOUND' });
    return ['10.0.0.10'];
  },
  async tcp(host, port) {
    if (probe.fail === 'tcp') throw Object.assign(new Error(`connect ETIMEDOUT ${host}:${port}`), { code: 'ETIMEDOUT' });
  },
  async tls(_host, _port, ca) {
    const chain = [
      { subject: 'dc01.corp.example.com', issuer: 'Example Test CA', validTo: 'Dec 31 2027', fingerprint: 'AA:BB', isCa: false, pem: '-----BEGIN CERTIFICATE-----\nleaf\n-----END CERTIFICATE-----\n' },
      { subject: 'Example Test CA', issuer: 'Example Test CA', validTo: 'Dec 11 2036', fingerprint: TEST_CA_FP, isCa: true, pem: TEST_CA },
    ];
    if (probe.fail === 'altname') return { authorized: false, error: 'ERR_TLS_CERT_ALTNAME_INVALID', subject: 'other.example.com', issuer: 'Example Test CA', validTo: 'Dec 31 2027', chain };
    // trusted once the CA was taken over
    if (probe.fail === 'tls' && !ca?.includes(TEST_CA.slice(30, 80)))
      return { authorized: false, error: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', subject: 'dc01.corp.example.com', issuer: 'Example Test CA', validTo: 'Dec 31 2027', chain };
    return { authorized: true, error: null, subject: 'server', issuer: 'Public CA', validTo: 'Dec 31 2027', chain };
  },
};

// ---------------------------------------------------------------------------- setup

const sources: Record<string, string> = {};
const vmDeps: VmDeps = { ldapFactory: fakeLdap, http: fakeHttp, azureToken: async () => 'arm-token', netProbe: probe };
const adSource = (name: string, baseDn: string) => ({
  name,
  kind: 'ad',
  config: { url: 'ldaps://dc01.corp.example.com:636', baseDn, bindDn: 'CN=svc-cmdb,OU=Service,DC=corp,DC=example,DC=com', serversOnly: true },
  secrets: { bindPassword: 'ad-pw' },
});
const azureSource = { name: 'Azure', kind: 'azure', config: { auth: 'managed_identity', includeArc: true, includeAzureVms: true } };
const meSource = { name: 'Patch management', kind: 'manageengine', config: { variant: 'cloud', product: 'endpoint_central', baseUrl: 'https://me.example.eu', accountsUrl: 'https://accounts.zoho.eu', clientId: '1000.ABC', patchStatus: true }, secrets: { clientSecret: 'zoho-secret', refreshToken: 'refresh-ok' } };
const rubrikSource = { name: 'Backup', kind: 'rubrik', config: { url: 'https://acme.my.rubrik.com', clientId: 'client|abc', objectTypes: ['vsphere', 'hyperv', 'azure', 'gcp'] }, secrets: { clientSecret: 'rsc-secret' } };

async function run(id: string) {
  return (await admin.post(`/api/vm-sources/${id}/run?wait=true`).expect(200)).body;
}
async function vmByName(name: string) {
  const { rows } = await pool.query('SELECT * FROM asset WHERE name = $1', [name]);
  return rows[0];
}
async function list(s: Session = admin, q = '') {
  return (await s.get(`/api/vms${q}`).expect(200)).body as VmListResponse;
}
async function observations(name: string) {
  const { rows } = await pool.query(`SELECT o.*, s.name AS source_name FROM vm_observation o JOIN vm_source s ON s.id = o.source_id WHERE o.name_key = $1 ORDER BY s.name`, [name]);
  return rows;
}

beforeAll(async () => {
  ({ app, pool, config } = await setupTestApp({ deps: { vms: vmDeps } }));
  admin = await login(app, 'admin');
  editor = await login(app, 'editor');
  viewer = await login(app, 'viewer');
  operator = await login(app, 'operator');
  for (const p of (await viewer.get('/api/plants').expect(200)).body as { id: string; code: string }[]) plants[p.code] = p.id;
});

afterAll(async () => {
  await pool.end();
});

// ---------------------------------------------------------------------------- tests

describe('rules', () => {
  it('normalises names', () => {
    expect(normalizeVmName('mucvmsql02.corp.example.com')).toEqual({ key: 'MUCVMSQL02', altered: false });
    expect(normalizeVmName('MUCVMERP01 (old)')).toEqual({ key: 'MUCVMERP01', altered: true });
    expect(normalizeVmName('MUCVMERP01_restore')).toEqual({ key: 'MUCVMERP01', altered: true });
    expect(normalizeVmName('  DETVMIT2 ')).toEqual({ key: 'DETVMIT2', altered: false });
    expect(normalizeVmName('10.1.2.3').key).toBe('10123');
    expect(normalizeVmName('').key).toBe('');
  });

  it('recognises VMs by name or by what the source knows', () => {
    expect(looksLikeVm('DETVMIT2', null, DEFAULT_VM_SETTINGS)).toBe(true);
    expect(looksLikeVm('MUCHVHOST09', null, DEFAULT_VM_SETTINGS)).toBe(false);
    expect(looksLikeVm('MUCHVHOST09', true, DEFAULT_VM_SETTINGS)).toBe(true);
    expect(looksLikeVm('MUCVMSRV', false, DEFAULT_VM_SETTINGS)).toBe(false);
    expect(looksLikeVm('MUCVMSRV', null, { vmPattern: '(' })).toBe(false);
  });

  it('derives the platform from the hardware', () => {
    const r = DEFAULT_VM_SETTINGS.platformRules;
    expect(platformFromHardware(['VMware, Inc.', 'VMware7,1'], r)).toEqual({ platform: 'VMware vSphere', virtual: true });
    expect(platformFromHardware(['Microsoft Corporation', 'Virtual Machine'], r)).toEqual({ platform: 'Hyper-V', virtual: true });
    expect(platformFromHardware(['QEMU', 'Standard PC (Q35 + ICH9, 2009)'], r)?.platform).toBe('HPE VM Essentials');
    expect(platformFromHardware(['GCP', 'Google', 'Google Compute Engine'], r)?.platform).toBe('Google Cloud');
    expect(platformFromHardware(['HPE', 'ProLiant DL380 Gen11'], r)).toEqual({ platform: 'Other', virtual: false });
    expect(platformFromHardware([null, ''], r)).toBeNull();
  });

  it('reads the OU path', () => {
    expect(ouPath('CN=X,OU=Production,OU=MUC,OU=Servers,DC=corp,DC=example,DC=com')).toBe('Servers › MUC › Production');
    expect(ouPath('CN=X,CN=Computers,DC=corp,DC=com')).toBeNull();
  });

  it('computes chips and gaps', () => {
    const active = new Set(['ad', 'arc', 'patch', 'backup'] as const);
    const c = vmChips({ os: 'Windows Server 2022', attributes: {} }, [{ asset_id: 'x', category: 'ad', data: { health: 'ok' }, missing_since: null, source_name: 'AD' }], new Set(active));
    expect(c.chips.ad.state).toBe('ok');
    expect(c.chips.cloud).toMatchObject({ category: 'arc', state: 'missing' });
    expect(c.gaps).toEqual(['arc_missing', 'patch_missing', 'backup_missing']);
    const exempt = vmChips({ os: 'Ubuntu', attributes: { backup: false, patch_exempt: true, arc_exempt: true } }, [{ asset_id: 'x', category: 'patch', data: { health: 'ok' }, missing_since: null, source_name: 'P' }], new Set(active));
    expect(exempt.gaps).toEqual([]);
    expect(exempt.chips.ad.state).toBe('na');
    const gone = vmChips({ os: 'Windows', attributes: {} }, [{ asset_id: 'x', category: 'ad', data: { health: 'warn', stale: true, health_note: 'Last logon 200 days ago' }, missing_since: null, source_name: 'AD' }], new Set(active));
    expect(gone.gaps).toEqual(['gone']);
    // a problem is not a sign of a deleted VM
    const critical = vmChips({ os: 'Linux', attributes: {} }, [{ asset_id: 'x', category: 'patch', data: { health: 'warn', health_note: '2 critical' }, missing_since: null, source_name: 'P' }], new Set(active));
    expect(critical.gaps).toEqual(['arc_missing', 'patch_warn', 'backup_missing']);
  });
});

describe('sources', () => {
  it('only administrators manage sources; secrets are encrypted and never returned', async () => {
    await editor.post('/api/vm-sources', adSource('corp.example.com', 'DC=corp,DC=example,DC=com')).expect(403);
    await viewer.get('/api/vm-sources').expect(403);
    await admin.post('/api/vm-sources', { ...adSource('bad', 'x'), config: { url: 'http://dc', baseDn: 'x', bindDn: 'y' } }).expect(400);
    await admin.post('/api/vm-sources', { name: 'x', kind: 'azure', config: { auth: 'client_secret' } }).expect(400);
    await admin.post('/api/vm-sources', { name: 'x', kind: 'manageengine', config: { variant: 'cloud', baseUrl: 'https://me.example.eu' } }).expect(400);
    // HTTP APIs: credentials are never sent unencrypted (plain LDAP is a deliberate choice, see below)
    await admin.post('/api/vm-sources', { ...rubrikSource, name: 'x', config: { ...rubrikSource.config, url: 'http://acme.my.rubrik.com' } }).expect(400);
    const s = (await admin.post('/api/vm-sources', adSource('corp.example.com', 'DC=corp,DC=example,DC=com')).expect(201)).body as VmSource;
    expect(s.secrets_set).toEqual(['bindPassword']);
    expect(JSON.stringify(s)).not.toContain('ad-pw');
    const { rows } = await pool.query('SELECT secrets_enc FROM vm_source WHERE id = $1', [s.id]);
    expect(rows[0].secrets_enc).toMatch(/^v1:/);
    await admin.post('/api/vm-sources', adSource('corp.example.com', 'DC=corp,DC=example,DC=com')).expect(409);
    sources.ad = s.id;
    sources.ad2 = (await admin.post('/api/vm-sources', adSource('plant.example.local', 'DC=plant,DC=example,DC=local')).expect(201)).body.id;
    sources.azure = (await admin.post('/api/vm-sources', azureSource).expect(201)).body.id;
    sources.me = (await admin.post('/api/vm-sources', meSource).expect(201)).body.id;
    sources.rubrik = (await admin.post('/api/vm-sources', rubrikSource).expect(201)).body.id;
    // keeping a secret when it is not sent again
    const upd = (await admin.put(`/api/vm-sources/${sources.me}`, { ...meSource, secrets: {} }).expect(200)).body as VmSource;
    expect(upd.secrets_set.sort()).toEqual(['clientSecret', 'refreshToken']);
  });
});

describe('merging', () => {
  it('Active Directory: creates VMs by name pattern and plant prefix, links documented devices, skips physical servers', async () => {
    const r = await run(sources.ad);
    expect(r).toMatchObject({ status: 'ok', found: 7, created: 3, linked: 2, review: 1, skipped: 1 });
    const sql = await vmByName('MUCVMSQL02');
    expect(sql).toMatchObject({ type: 'vm', plant_id: plants.MUC, fqdn: 'mucvmsql02.corp.example.com', os: 'Windows Server 2019 Datacenter', created_by: null });
    expect((await vmByName('PRGVMPRT01')).plant_id).toBe(plants.PRG);
    const dc = await observations('MUC-DC01');
    expect(dc[0]).toMatchObject({ state: 'linked', matched_by: 'name' });
    expect((await vmByName('muc-dc01')).id).toBe(dc[0].asset_id);
    const esx = await observations('MUC-ESX01');
    expect(esx[0]).toMatchObject({ state: 'linked' });
    expect((await observations('MUCHVHOST09'))[0].state).toBe('skipped');
    expect((await observations('XQZVMAPP01'))[0]).toMatchObject({ state: 'review', review_reason: 'unknown_plant' });
    expect(await vmByName('MUCHVHOST09')).toBeUndefined();
    const audit = (await pool.query(`SELECT changes FROM audit_log WHERE action = 'create' AND entity_label = 'MUCVMSQL02'`)).rows[0];
    expect(audit.changes._source).toBe('VM inventory: corp.example.com');
  });

  it('same name in another domain is never merged automatically', async () => {
    const r = await run(sources.ad2);
    expect(r).toMatchObject({ status: 'ok', found: 1, created: 0, review: 1 });
    const o = (await observations('MUCVMSQL02')).find((x) => x.source_name === 'plant.example.local');
    expect(o).toMatchObject({ state: 'review', review_reason: 'domain_mismatch', review_asset_id: (await vmByName('MUCVMSQL02')).id });
  });

  it('Azure Arc and Azure VMs: every source counts – links, creates, fills the platform, follows the pages', async () => {
    const r = await run(sources.azure);
    expect(r.status).toBe('ok');
    expect(r).toMatchObject({ found: 6, created: 3, linked: 2, skipped: 1 });
    const sql = await vmByName('MUCVMSQL02');
    expect(sql.attributes).toMatchObject({ platform: 'VMware vSphere', vcpu: 4, ram_gb: 16 });
    expect(sql.ip_address).toBe('10.10.20.31');
    const ham = await vmByName('HAMVMFS01');
    expect(ham).toMatchObject({ plant_id: plants.HAM });
    expect(ham.attributes).toMatchObject({ platform: 'Hyper-V', vcpu: 2, ram_gb: 8 });
    expect(await vmByName('SINVMAPP03')).toBeTruthy();
    expect(await vmByName('CGNHV03')).toBeUndefined();
    const az = await vmByName('MUCVMAZ01');
    expect(az).toMatchObject({ ip_address: '10.20.4.11', os: 'Windows Server 2022 Datacenter Azure Edition' });
    expect(az.attributes.platform).toBe('Azure');
    expect(r.warnings).toEqual([expect.stringContaining('detectedProperties')]);
    const graphCalls = calls.filter((c) => c.url === RESOURCE_GRAPH_URL);
    expect(graphCalls.every((c) => c.headers?.authorization === 'Bearer arm-token')).toBe(true);
    expect(graphCalls.some((c) => JSON.parse(c.body!).options.$skipToken === 'page2')).toBe(true);
  });

  it('ManageEngine cloud: Zoho token, computers and patch status', async () => {
    const r = await run(sources.me);
    expect(r).toMatchObject({ status: 'ok', found: 3, created: 1, linked: 2 });
    const o = (await observations('MUCVMSQL02')).find((x) => x.category === 'patch');
    expect(o.data.facts).toContainEqual(['Missing patches', '3 (1 critical)']);
    expect(o.data.health).toBe('warn');
    const cgn = (await observations('CGNVMMES01'))[0];
    expect(cgn.data).toMatchObject({ health: 'warn', health_note: expect.stringContaining('60 days ago') });
    expect((await vmByName('CGNVMMES01')).plant_id).toBe(plants.CGN);
    const token = calls.find((c) => c.url === 'https://accounts.zoho.eu/oauth/v2/token')!;
    expect(token.body).toContain('grant_type=refresh_token');
  });

  it('Rubrik: SLA and snapshot age, schema fallback with warning, relics and copies are not created', async () => {
    const r = await run(sources.rubrik);
    expect(r.status).toBe('ok');
    expect(r.warnings).toEqual([
      expect.stringContaining('Hyper-V VMs: SLA / snapshot fields not available'),
      expect.stringContaining('Azure VMs: could not be read'),
      expect.stringContaining('Incomplete read'),
    ]);
    const mes = (await observations('MUCVMMES01')).find((x) => x.category === 'backup' && x.name === 'MUCVMMES01');
    expect(mes.data).toMatchObject({ health: 'warn', platform: 'VMware vSphere' });
    const copy = (await observations('MUCVMMES01')).find((x) => x.name === 'MUCVMMES01 (old)');
    expect(copy).toMatchObject({ state: 'review', review_reason: 'name_differs', review_asset_id: (await vmByName('MUCVMMES01')).id });
    expect((await observations('MUCVMOLD01'))[0].state).toBe('skipped');
    expect(await vmByName('MUCVMOLD01')).toBeUndefined();
    const chi = (await observations('CHIVMDC02'))[0];
    expect(chi.data).toMatchObject({ health: 'bad', health_note: expect.stringContaining('Not protected') });
    expect((await observations('HAMVMFS01')).find((x) => x.category === 'backup')).toMatchObject({ state: 'linked' });
    expect(calls.some((c) => c.url.endsWith('/api/graphql') && String(c.body).includes('gcpNativeGceInstances') && String(c.body).includes('physicalPath'))).toBe(false);
  });

  it('Rubrik knows a VM twice: both objects belong to the one VM and show where they are', async () => {
    const vm = await vmByName('MUCVMMES01');
    const backup = (await observations('MUCVMMES01')).filter((x) => x.category === 'backup' && x.name === 'MUCVMMES01');
    expect(backup).toHaveLength(2);
    expect(backup.every((x) => x.state === 'linked' && x.asset_id === vm.id && x.source_id === sources.rubrik)).toBe(true);
    const d = (await viewer.get(`/api/vms/${vm.id}/sources`).expect(200)).body as { observations: VmObservation[] };
    const facts = d.observations.filter((o) => o.category === 'backup').map((o) => Object.fromEntries(o.data.facts ?? []));
    expect(facts).toContainEqual(expect.objectContaining({ Location: 'vcenter.corp.example.com › MUC › muc-esx01', 'Rubrik cluster': 'RBK-MUC' }));
    expect(facts).toContainEqual(expect.objectContaining({ Location: 'vcenter-dr.corp.example.com › DR › dr-esx01', 'Rubrik cluster': 'RBK-DR' }));
  });

  it('a second run changes nothing and creates nothing twice', async () => {
    const before = (await pool.query(`SELECT count(*)::int AS n FROM asset WHERE type = 'vm'`)).rows[0].n;
    for (const id of [sources.ad, sources.azure, sources.me, sources.rubrik]) expect((await run(id)).created).toBe(0);
    expect((await pool.query(`SELECT count(*)::int AS n FROM asset WHERE type = 'vm'`)).rows[0].n).toBe(before);
  });
});

describe('VM list', () => {
  it('shows where every VM is found and what is missing', async () => {
    const l = await list();
    const byName = Object.fromEntries(l.items.map((i) => [i.name, i]));
    expect(l.active_categories.sort()).toEqual(['ad', 'arc', 'azure', 'backup', 'patch']);
    expect(byName.MUCVMSQL02.chips).toMatchObject({ ad: { state: 'ok' }, cloud: { category: 'arc', state: 'ok' }, patch: { state: 'warn' }, backup: { state: 'missing' } });
    expect(byName.MUCVMSQL02.gaps).toEqual(['patch_warn', 'backup_missing']);
    expect(byName.MUCVMSQL02.platform).toBe('VMware vSphere');
    expect(byName.MUCVMMES01.gaps).toEqual(['arc_warn', 'backup_warn']);
    expect(byName.MUCVMMES01.power).toBe('off');
    // AD, Azure Arc, patch management, backup – Rubrik knows it twice, but it is one source
    expect(byName.MUCVMMES01.sources).toBe(4);
    expect(byName.MUCVMAZ01.chips.cloud).toMatchObject({ category: 'azure', state: 'ok' });
    expect(byName.MUCVMAZ01.power).toBe('on');
    expect(byName.PRGVMPRT01.gaps).toEqual(['gone']);
    expect(byName.HAMVMFS01.chips.backup.state).toBe('ok');
    expect(byName.CHIVMDC02.chips.backup).toMatchObject({ state: 'missing', note: expect.stringContaining('Not protected') });
    expect(l.counts.backup_missing).toBeGreaterThan(0);
    expect(l.counts.review).toBe(3);
    const filtered = await list(admin, '?gap=backup_missing');
    expect(filtered.items.every((i) => i.gaps.includes('backup_missing'))).toBe(true);
    expect((await list(admin, '?platform=Hyper-V')).items.map((i) => i.name).sort()).toEqual(['HAMVMFS01']);
    await admin.get('/api/vms?gap=nonsense').expect(400);
  });

  it('respects the plant scope', async () => {
    const l = await list(operator);
    expect(l.items.length).toBeGreaterThan(0);
    expect(l.items.every((i) => i.plant_code === 'MUC')).toBe(true);
    const ham = await vmByName('HAMVMFS01');
    await operator.get(`/api/vms/${ham.id}/sources`).expect(403);
    const mine = await vmByName('MUCVMSQL02');
    const d = (await operator.get(`/api/vms/${mine.id}/sources`).expect(200)).body as { observations: VmObservation[] };
    expect(d.observations.map((o) => o.category).sort()).toEqual(['ad', 'arc', 'patch']);
    expect(d.observations[0]).not.toHaveProperty('raw');
  });
});

describe('review', () => {
  it('needs write permission and hides other plants', async () => {
    await viewer.get('/api/vm-observations').expect(403);
    const all = (await admin.get('/api/vm-observations').expect(200)).body as VmObservation[];
    expect(all.map((o) => o.name).sort()).toEqual(['MUCVMMES01 (old)', 'MUCVMSQL02', 'XQZVMAPP01']);
    const forLocal = (await (await login(app, 'local')).get('/api/vm-observations').expect(200)).body as VmObservation[];
    expect(forLocal.map((o) => o.name).sort()).toEqual(['MUCVMMES01 (old)', 'MUCVMSQL02']);
  });

  it('create with a chosen plant, merge, ignore, unlink and reset', async () => {
    const obs = (await admin.get('/api/vm-observations').expect(200)).body as VmObservation[];
    const xqz = obs.find((o) => o.name === 'XQZVMAPP01')!;
    await operator.post(`/api/vm-observations/${xqz.id}/create`, { plant_id: plants.MUC }).expect(403); // operators may not write
    const created = (await editor.post(`/api/vm-observations/${xqz.id}/create`, { plant_id: plants.CHI }).expect(201)).body;
    expect(await vmByName('XQZVMAPP01')).toMatchObject({ id: created.id, plant_id: plants.CHI });

    const copy = obs.find((o) => o.name === 'MUCVMMES01 (old)')!;
    await editor.post(`/api/vm-observations/${copy.id}/link`, { asset_id: copy.review_asset_id }).expect(200);
    expect((await pool.query('SELECT state, matched_by FROM vm_observation WHERE id = $1', [copy.id])).rows[0]).toEqual({ state: 'linked', matched_by: 'manual' });

    const other = obs.find((o) => o.name === 'MUCVMSQL02')!;
    await editor.post(`/api/vm-observations/${other.id}/ignore`).expect(200);
    expect((await list()).counts.review).toBe(0);

    // unlink: never linked automatically again
    const ad = (await observations('MUCVMSQL02')).find((x) => x.source_name === 'corp.example.com');
    await editor.post(`/api/vm-observations/${ad.id}/unlink`).expect(200);
    await run(sources.ad);
    expect((await pool.query('SELECT state, review_reason FROM vm_observation WHERE id = $1', [ad.id])).rows[0]).toEqual({ state: 'review', review_reason: 'unlinked' });
    // reset: automatic matching again
    expect((await editor.post(`/api/vm-observations/${ad.id}/reset`).expect(200)).body.state).toBe('linked');
    // raw data for troubleshooting – administrators only
    await editor.get(`/api/vm-observations/${ad.id}/raw`).expect(403);
    const raw = (await admin.get(`/api/vm-observations/${ad.id}/raw`).expect(200)).body.raw;
    expect(raw.dn).toContain('CN=MUCVMSQL02');
  });

  it('a VM that disappears from a source is marked as missing, not deleted', async () => {
    const saved = adEntries['DC=corp,DC=example,DC=com'];
    adEntries['DC=corp,DC=example,DC=com'] = saved.filter((e) => e.cn !== 'MUCVMMES01');
    try {
      const r = await run(sources.ad);
      expect(r.missing).toBe(1);
      const o = (await observations('MUCVMMES01')).find((x) => x.category === 'ad');
      expect(o.missing_since).not.toBeNull();
      const item = (await list()).items.find((i) => i.name === 'MUCVMMES01')!;
      expect(item.chips.ad).toMatchObject({ state: 'missing', note: expect.stringContaining('No longer reported by corp.example.com') });
      expect(await vmByName('MUCVMMES01')).toMatchObject({ status: 'active' });
    } finally {
      adEntries['DC=corp,DC=example,DC=com'] = saved;
    }
    await run(sources.ad);
    expect((await observations('MUCVMMES01')).find((x) => x.category === 'ad').missing_since).toBeNull();
  });
});

describe('failures and troubleshooting', () => {
  it('a failed run keeps the data and explains what to do', async () => {
    state.azureForbidden = true;
    try {
      const r = await run(sources.azure);
      expect(r.status).toBe('error');
      expect(r.error).toContain('no permission');
      expect(r.error).toContain('Hint: Assign the role "Reader"');
      expect((await observations('HAMVMFS01')).find((x) => x.category === 'arc').missing_since).toBeNull();
      const s = ((await admin.get('/api/vm-sources').expect(200)).body as VmSource[]).find((x) => x.id === sources.azure)!;
      expect(s.last_status).toMatch(/^Failed:/);
      expect(s.last_run).toMatchObject({ status: 'error' });
    } finally {
      state.azureForbidden = false;
    }
  });

  it('a source that is set up but delivers nothing is shown on the VM page – with the reason for administrators', async () => {
    const zoho = (await admin.post('/api/vm-sources', { ...meSource, name: 'Zoho', secrets: { clientSecret: 'zoho-secret', refreshToken: 'expired' } }).expect(201)).body as VmSource;
    try {
      const vm = await vmByName('MUCVMSQL02');
      const sourcesOf = async (s: Session, id = vm.id) => (await s.get(`/api/vms/${id}/sources`).expect(200)).body as { idle_sources: VmIdleSource[] };
      expect((await sourcesOf(admin)).idle_sources).toEqual([expect.objectContaining({ id: zoho.id, name: 'Zoho', kind: 'manageengine', category: 'patch', last_run_at: null, last_status: null })]);
      expect((await run(zoho.id)).status).toBe('error');
      expect((await sourcesOf(admin)).idle_sources).toEqual([expect.objectContaining({ id: zoho.id, last_status: expect.stringContaining('Zoho sign-in failed: invalid_code') })]);
      // the error text is for administrators only
      expect((await sourcesOf(viewer)).idle_sources).toEqual([expect.objectContaining({ id: zoho.id, last_run_at: expect.any(String), last_status: null })]);
      // devices that are not VMs do not list them
      expect((await sourcesOf(admin, (await vmByName('muc-esx01')).id)).idle_sources).toEqual([]);
      // disabled: not expected any more
      await admin.put(`/api/vm-sources/${zoho.id}`, { ...meSource, name: 'Zoho', enabled: false, secrets: {} }).expect(200);
      expect((await sourcesOf(admin)).idle_sources).toEqual([]);
    } finally {
      await admin.del(`/api/vm-sources/${zoho.id}`).expect(204);
    }
  });

  it('"Check connection" goes step by step and gives hints', async () => {
    const check = (body: object) => admin.post('/api/vm-sources/check', body).expect(200).then((r) => r.body);
    const good = await check({ ...adSource('x', 'DC=corp,DC=example,DC=com') });
    expect(good.ok).toBe(true);
    expect(good.steps.map((s: { key: string; status: string }) => `${s.key}:${s.status}`)).toEqual(['dns:ok', 'tcp:ok', 'tls:ok', 'auth:ok', 'query:ok', 'fields:ok']);
    expect(good.sample).toContain('MUCVMSQL02');

    const wrongPw = await check({ ...adSource('x', 'DC=corp,DC=example,DC=com'), secrets: { bindPassword: 'nope' } });
    expect(wrongPw.ok).toBe(false);
    expect(wrongPw.steps.find((s: { key: string }) => s.key === 'auth')).toMatchObject({ status: 'failed', hint: expect.stringContaining('Bind DN or password') });

    // stored secrets are used when the form sends none
    const stored = await check({ ...adSource('x', 'DC=corp,DC=example,DC=com'), id: sources.ad, secrets: {} });
    expect(stored.ok).toBe(true);

    probe.fail = 'tls';
    const untrusted = await check(adSource('x', 'DC=corp,DC=example,DC=com'));
    expect(untrusted.steps.find((s: { key: string }) => s.key === 'tls')).toMatchObject({ status: 'failed', hint: expect.stringContaining('Trust this certificate') });
    expect(untrusted.steps.find((s: { key: string }) => s.key === 'auth').status).toBe('skipped');
    probe.fail = 'tcp';
    const blocked = await check(azureSource);
    expect(blocked.steps.find((s: { key: string }) => s.key === 'tcp')).toMatchObject({ status: 'failed', hint: expect.stringContaining('firewall') });
    probe.fail = 'dns';
    const dns = await check(rubrikSource);
    expect(dns.steps[0]).toMatchObject({ key: 'dns', status: 'failed', hint: expect.stringContaining('DNS') });
    probe.fail = undefined;

    const zoho = await check({ ...meSource, secrets: { clientSecret: 'zoho-secret', refreshToken: 'expired' } });
    expect(zoho.steps.find((s: { key: string }) => s.key === 'auth')).toMatchObject({ status: 'failed', hint: expect.stringContaining('refresh token is invalid') });

    const rubrik = await check(rubrikSource);
    expect(rubrik.ok).toBe(true);
    expect(rubrik.steps.find((s: { key: string }) => s.key === 'fields').status).toBe('warn');
    const badRubrik = await check({ ...rubrikSource, secrets: { clientSecret: 'old' } });
    expect(badRubrik.steps.find((s: { key: string }) => s.key === 'auth')).toMatchObject({ status: 'failed', hint: expect.stringContaining('secret') });
    await editor.post('/api/vm-sources/check', adSource('x', 'y')).expect(403);
  });

  it('settings validate the name pattern', async () => {
    const s = (await viewer.get('/api/vm-settings').expect(200)).body;
    expect(s.vmPattern).toBe('^[A-Z0-9]{3}VM');
    await editor.put('/api/vm-settings', s).expect(403);
    await admin.put('/api/vm-settings', { ...s, vmPattern: '([' }).expect(400);
    await admin.put('/api/vm-settings', { ...s, vmPattern: '^(A+)+X' }).expect(400);
    await admin.put('/api/vm-settings', { ...s, staleDays: 30 }).expect(200);
    expect((await viewer.get('/api/vm-settings').expect(200)).body.staleDays).toBe(30);
  });
});

describe('review fixes', () => {
  it('parallel runs of different sources never create the same VM twice', async () => {
    const a = (await admin.post('/api/vm-sources', { name: 'Push A', kind: 'push', config: { category: 'patch' } }).expect(201)).body.id;
    const b = (await admin.post('/api/vm-sources', { name: 'Push B', kind: 'push', config: { category: 'backup' } }).expect(201)).body.id;
    const items = { items: [{ name: 'HAMVMPAR01' }, { name: 'HAMVMPAR02' }], complete: false };
    await Promise.all([admin.put(`/api/vm-sources/${a}/observations`, items).expect(200), admin.put(`/api/vm-sources/${b}/observations`, items).expect(200)]);
    const { rows } = await pool.query(`SELECT name, count(*)::int AS n FROM asset WHERE name IN ('HAMVMPAR01', 'HAMVMPAR02') GROUP BY name ORDER BY name`);
    expect(rows).toEqual([{ name: 'HAMVMPAR01', n: 1 }, { name: 'HAMVMPAR02', n: 1 }]);
    for (const id of [a, b]) await admin.del(`/api/vm-sources/${id}`).expect(204);
  });

  it('one broken record does not stop the run', async () => {
    const id = (await admin.post('/api/vm-sources', { name: 'Push C', kind: 'push', config: { category: 'other' } }).expect(201)).body.id;
    const r = (await admin.put(`/api/vm-sources/${id}/observations`, { items: [{ name: 'HAMVMOK01', last_activity: 'garbage' }, { name: 'HAMVMOK02', ip: '999.1.1.1', os: 'x'.repeat(200) }] }).expect(200)).body;
    expect(r).toMatchObject({ status: 'ok', created: 2 });
    expect((await vmByName('HAMVMOK01')).last_seen_at).toBeNull();
    expect((await vmByName('HAMVMOK02')).ip_address).toBeNull();
    await admin.del(`/api/vm-sources/${id}`).expect(204);
  });

  it('a record the database refuses becomes a warning, the others are stored', async () => {
    const id = (await admin.post('/api/vm-sources', { name: 'Push E', kind: 'push', config: { category: 'other' } }).expect(201)).body.id;
    await withTransaction(pool, async (db) => {
      const ctx = new MergeContext(db, DEFAULT_VM_SETTINGS, 'Push E');
      await ctx.load();
      const stats = await mergeFindings(ctx, id, true, [{ key: 'bad', name: 'HAMVMBAD01', category: 'nonsense' as never }, { key: 'good', name: 'HAMVMGOOD01', category: 'other' }], false);
      expect(stats).toMatchObject({ found: 1, created: 1 });
      expect(ctx.warnings[0]).toContain('HAMVMBAD01: skipped');
    });
    expect(await vmByName('HAMVMBAD01')).toBeUndefined();
    expect(await vmByName('HAMVMGOOD01')).toBeTruthy();
    await admin.del(`/api/vm-sources/${id}`).expect(204);
  });

  it('a source that suddenly reports nothing does not mark everything as missing', async () => {
    const saved = adEntries['DC=corp,DC=example,DC=com'];
    adEntries['DC=corp,DC=example,DC=com'] = [];
    try {
      const r = await run(sources.ad);
      expect(r.status).toBe('ok');
      expect(r.missing).toBe(0);
      expect(r.warnings.join(' ')).toContain('no computer objects found');
    } finally {
      adEntries['DC=corp,DC=example,DC=com'] = saved;
    }
  });

  it('plant scope: push needs an unrestricted token, findings of other plants cannot be changed', async () => {
    const push = (await admin.post('/api/vm-sources', { name: 'Push D', kind: 'push', config: { category: 'other' } }).expect(201)).body.id;
    const scoped = (await admin.post('/api/settings/api-tokens', { name: 'MUC only', role: 'editor', plant_scope: [plants.MUC] }).expect(201)).body.token as string;
    await request(app).put(`/api/vm-sources/${push}/observations`).set('authorization', `Bearer ${scoped}`).send({ items: [{ name: 'HAMVMX01' }] }).expect(403);
    // unauthenticated: rejected before the (large) body is read
    await request(app).put(`/api/vm-sources/${push}/observations`).send({ items: [] }).expect(401);
    await admin.del(`/api/vm-sources/${push}`).expect(204);

    // a finding with a MUC name, linked by hand to a HAM device
    const obs = (await observations('MUCVMMES01')).find((x) => x.name === 'MUCVMMES01 (old)');
    const ham = await vmByName('HAMVMFS01');
    await admin.post(`/api/vm-observations/${obs.id}/link`, { asset_id: ham.id }).expect(200);
    const local = await login(app, 'local');
    await local.post(`/api/vm-observations/${obs.id}/ignore`).expect(404);
    await local.post(`/api/vm-observations/${obs.id}/reset`).expect(404);
    await admin.post(`/api/vm-observations/${obs.id}/link`, { asset_id: (await vmByName('MUCVMMES01')).id }).expect(200);
    await local.post(`/api/vm-observations/${obs.id}/unlink`).expect(200);
  });

  it('"Check connection" does not send stored secrets to another address', async () => {
    const seen: string[] = [];
    const before = calls.length;
    const res = (await admin.post('/api/vm-sources/check', { ...rubrikSource, id: sources.rubrik, config: { ...rubrikSource.config, url: 'https://evil.example.com' }, secrets: {} }).expect(200)).body;
    for (const c of calls.slice(before)) seen.push(c.body ?? '');
    expect(seen.join(' ')).not.toContain('rsc-secret');
    expect(res.steps.find((s: { key: string }) => s.key === 'auth').status).toBe('failed');
  });

  it('the summary for the start page has the counts only', async () => {
    const s = (await viewer.get('/api/vms?summary=true').expect(200)).body as VmListResponse;
    expect(s.items).toEqual([]);
    expect(s.counts.all).toBeGreaterThan(0);
  });
});

describe('Active Directory without exporting a certificate', () => {
  const ad = (config: Record<string, unknown>) => ({ ...adSource('x', 'DC=corp,DC=example,DC=com'), config: { ...adSource('x', 'DC=corp,DC=example,DC=com').config, ...config } });
  const step = (r: { steps: { key: string; status: string; hint: string | null; detail: string }[] }, key: string) => r.steps.find((x) => x.key === key)!;
  const check = (body: object) => admin.post('/api/vm-sources/check', body).expect(200).then((r) => r.body);

  it('offers the certificate the server sends – after "Trust" the connection is checked and works', async () => {
    probe.fail = 'tls';
    try {
      const first = await check(ad({}));
      expect(first.ok).toBe(false);
      expect(step(first, 'tls')).toMatchObject({ status: 'failed', hint: expect.stringContaining('Trust this certificate') });
      expect(step(first, 'tls').detail).toContain('Chain: dc01.corp.example.com ← Example Test CA');
      expect(first.trustOffer).toMatchObject({ subject: 'Example Test CA', fingerprint: TEST_CA_FP, isCa: true });
      expect(first.trustOffer.pem).toContain('BEGIN CERTIFICATE');
      // the form takes the PEM over and checks again
      const second = await check(ad({ caPem: first.trustOffer.pem }));
      expect(second.ok).toBe(true);
      expect(second.trustOffer ?? null).toBeNull();
      // stored with the source; the API shows what is trusted
      const saved = (await admin.post('/api/vm-sources', { ...ad({ caPem: first.trustOffer.pem }), name: 'Trusted DC' }).expect(201)).body as VmSource;
      expect(saved.ca_info).toEqual([expect.objectContaining({ subject: 'Example Test CA', fingerprint: TEST_CA_FP, isCa: true })]);
      await admin.del(`/api/vm-sources/${saved.id}`).expect(204);
    } finally {
      probe.fail = undefined;
    }
  });

  it('a wrong host name is never "fixed" by trusting', async () => {
    probe.fail = 'altname';
    try {
      const r = await check(ad({}));
      expect(step(r, 'tls').status).toBe('failed');
      expect(r.trustOffer ?? null).toBeNull();
    } finally {
      probe.fail = undefined;
    }
  });

  it('LDAPS without checking the certificate: warning, but it works', async () => {
    probe.fail = 'tls';
    try {
      const r = await check(ad({ tlsVerify: false }));
      expect(step(r, 'tls')).toMatchObject({ status: 'warn', detail: expect.stringContaining('not checked') });
      expect(step(r, 'auth').status).toBe('ok');
      expect(r.ok).toBe(true);
      expect(r.trustOffer).toMatchObject({ fingerprint: TEST_CA_FP });
    } finally {
      probe.fail = undefined;
    }
  });

  it('plain LDAP on 389: allowed, with a clear warning', async () => {
    const r = await check(ad({ url: 'ldap://dc01.corp.example.com' }));
    expect(r.target).toBe('dc01.corp.example.com:389');
    expect(step(r, 'tls')).toMatchObject({ status: 'warn', detail: expect.stringContaining('clear text') });
    expect(step(r, 'auth').status).toBe('ok');
    const s = (await admin.post('/api/vm-sources', { ...ad({ url: 'ldap://dc01.corp.example.com:389' }), name: 'Plain LDAP' }).expect(201)).body as VmSource;
    expect((s.config as { url: string }).url).toBe('ldap://dc01.corp.example.com:389');
    await admin.del(`/api/vm-sources/${s.id}`).expect(204);
    // the hint when the domain controller insists on signing
    expect(ldapHint({ code: 8, name: 'StrongerAuthRequiredError', message: '00002028: LdapErr' })).toContain('ldaps://');
  });

  it('the TLS options trust a stored intermediate or server certificate without its root', () => {
    expect(tlsTrustOptions(TEST_CA)).toMatchObject({ rejectUnauthorized: true, allowPartialTrustChain: true });
    expect(tlsTrustOptions(TEST_CA).ca?.at(-1)).toBe(TEST_CA);
    expect(tlsTrustOptions(undefined)).toEqual({ rejectUnauthorized: true });
    expect(tlsTrustOptions(undefined, false)).toEqual({ rejectUnauthorized: false });
  });
});

describe('Rubrik schema differences', () => {
  const cfg = { url: 'https://acme.my.rubrik.com', clientId: 'c', objectTypes: ['vsphere' as const, 'gcp' as const] };
  const collect = (http: (req: HttpRequest) => Promise<HttpResponse>) => collectRubrikVms(cfg, { settings: DEFAULT_VM_SETTINGS, secrets: { clientSecret: 's' }, deps: { http } });

  it('location fields the schema does not know are left out – without a warning', async () => {
    const queries: string[] = [];
    const res = await collect(async (req) => {
      if (req.url.endsWith('/api/client_token')) return ok({ access_token: 't' });
      const q = String(JSON.parse(req.body!).query);
      queries.push(q);
      if (q.includes('physicalPath')) return ok({ errors: [{ message: 'Cannot query field "physicalPath" on type "VsphereVm".' }] });
      const root = q.includes('vSphereVmNewConnection') ? 'vSphereVmNewConnection' : 'gcpNativeGceInstances';
      const edges = root === 'vSphereVmNewConnection' ? [{ node: { id: 'v1', name: 'BIEVMAPP2', isRelic: false, effectiveSlaDomain: { name: 'Gold' }, newestSnapshot: { date: iso(0) } } }] : [];
      return ok({ data: { [root]: { pageInfo: { hasNextPage: false }, edges } } });
    });
    expect(res.warnings).toEqual([]);
    expect(res.partial).toBe(false);
    expect(res.found.map((f) => f.facts?.map(([k]) => k))).toEqual([['Object type', 'SLA domain', 'Last snapshot']]);
    // vSphere: with location, then without; GCP: never with location
    expect(queries.map((q) => [q.includes('gcp') ? 'gcp' : 'vsphere', q.includes('physicalPath')])).toEqual([
      ['vsphere', true],
      ['vsphere', false],
      ['gcp', false],
    ]);
  });

  it('the VM itself at the end of the path is not repeated as location', () => {
    const f = mapRubrik('hyperv', { id: 'h1', name: 'BIEVMAPP2', isRelic: false, effectiveSlaDomain: { name: 'BIE default SLA' }, newestSnapshot: { date: iso(0) }, cluster: { name: 'BIE-RBK' }, physicalPath: [{ name: 'BIE-RBK' }, { name: 'BIEHVCL01' }, { name: 'biehv03' }, { name: 'bievmapp2' }] }, 48, 'https://acme.my.rubrik.com/');
    expect(Object.fromEntries(f.facts ?? [])).toMatchObject({ Location: 'BIE-RBK › BIEHVCL01 › biehv03' });
    expect(Object.fromEntries(f.facts ?? [])).not.toHaveProperty('Rubrik cluster');
  });
});

describe('push API and schedule', () => {
  it('a script reports VMs with an API token', async () => {
    const push = (await admin.post('/api/vm-sources', { name: 'Hyper-V script', kind: 'push', config: { category: 'other' } }).expect(201)).body as VmSource;
    await admin.post(`/api/vm-sources/${push.id}/run?wait=true`).expect(400);
    const token = (await admin.post('/api/settings/api-tokens', { name: 'Hyper-V collector', role: 'editor' }).expect(201)).body.token as string;
    const put = (body: object, t = token) => request(app).put(`/api/vm-sources/${push.id}/observations`).set('authorization', `Bearer ${t}`).send(body);
    const res = await put({ items: [{ name: 'SINVMHV07', os: 'Windows Server 2022', platform: 'Hyper-V', vcpu: 2 }, { name: 'SINVMAPP03' }] }).expect(200);
    expect(res.body).toMatchObject({ trigger: 'push', status: 'ok', found: 2, created: 1, linked: 1 });
    expect((await vmByName('SINVMHV07')).attributes).toMatchObject({ platform: 'Hyper-V', vcpu: 2 });
    const second = await put({ items: [{ name: 'SINVMHV07' }] }).expect(200);
    expect(second.body.missing).toBe(1);
    await put({ items: [{ name: '' }] }).expect(400);
    await request(app).put(`/api/vm-sources/${sources.ad}/observations`).set('authorization', `Bearer ${token}`).send({ items: [] }).expect(400);
    const viewerToken = (await admin.post('/api/settings/api-tokens', { name: 'Read only', role: 'viewer' }).expect(201)).body.token as string;
    await put({ items: [] }, viewerToken).expect(403);
  });

  it('the scheduler runs due sources only', async () => {
    await pool.query(`UPDATE vm_source SET last_run_at = now()`);
    await pool.query(`UPDATE vm_source SET last_run_at = now() - interval '7 hours' WHERE id = $1`, [sources.me]);
    expect(await runDueVmSources(pool, config, { http: fakeHttp, ldapFactory: fakeLdap, azureToken: async () => 'arm-token' })).toBe(1);
    const { rows } = await pool.query(`SELECT trigger FROM vm_run WHERE source_id = $1 ORDER BY started_at DESC LIMIT 1`, [sources.me]);
    expect(rows[0].trigger).toBe('schedule');
  });

  it('deleting a source keeps the VMs', async () => {
    const before = (await pool.query(`SELECT count(*)::int AS n FROM asset WHERE type = 'vm'`)).rows[0].n;
    await admin.del(`/api/vm-sources/${sources.ad2}`).expect(204);
    expect((await pool.query(`SELECT count(*)::int AS n FROM asset WHERE type = 'vm'`)).rows[0].n).toBe(before);
    expect((await pool.query('SELECT count(*)::int AS n FROM vm_observation WHERE source_id = $1', [sources.ad2])).rows[0].n).toBe(0);
  });
});

describe('ignore automatically (Databricks, Kubernetes nodes …)', () => {
  const databricks = (n: number) => ({
    key: `/subscriptions/s1/resourcegroups/databricks-rg-ws1-abc/providers/microsoft.compute/virtualmachines/${n}`,
    name: `75c242a313744aa9854c89552b37f8${String(n).padStart(2, '0')}`,
    category: 'azure' as const,
    os: 'ubuntu',
    virtual: true,
    raw: { resourceGroup: 'databricks-rg-ws1-abc', tags: { Vendor: 'Databricks', ClusterName: 'etl' } },
  });
  let src = '';
  const merge = async (findings: Parameters<typeof mergeFindings>[3], settings = DEFAULT_VM_SETTINGS) =>
    withTransaction(pool, async (db) => {
      const ctx = new MergeContext(db, settings, 'Generated');
      await ctx.load();
      return mergeFindings(ctx, src, true, findings, false);
    });
  const obs = async (key: string) => (await pool.query('SELECT state, ignore_rule, review_reason, asset_id FROM vm_observation WHERE source_id = $1 AND key = $2', [src, key])).rows[0];

  beforeAll(async () => {
    src = (await admin.post('/api/vm-sources', { name: 'Generated', kind: 'push', config: { category: 'azure' } }).expect(201)).body.id;
  });
  afterAll(async () => {
    await admin.put('/api/vm-settings', { ...DEFAULT_VM_SETTINGS }).expect(200);
    await admin.del(`/api/vm-sources/${src}`).expect(204);
  });

  it('the default rules know Databricks, AKS nodes and generated names – and nothing else', () => {
    const rules = DEFAULT_VM_SETTINGS.ignoreRules;
    expect(matchIgnoreRule({ nameKey: 'NODE1', tags: { vendor: 'databricks' } }, rules)?.label).toBe('Azure Databricks cluster node');
    expect(matchIgnoreRule({ nameKey: 'NODE1', resourceGroup: 'Databricks-RG-ws-123' }, rules)?.label).toBe('Azure Databricks managed resource group');
    expect(matchIgnoreRule({ nameKey: 'AKS-NODEPOOL1-12345678-VM0', resourceGroup: 'MC_rg-aks_aks01_westeurope' }, rules)?.label).toContain('AKS');
    expect(matchIgnoreRule({ nameKey: normalizeVmName('75c3d79a32af495bb4e7766f523e8adc').key }, rules)?.label).toContain('32 hex');
    for (const s of [{ nameKey: 'MUCVMSQL02', resourceGroup: 'rg-erp', tags: { Vendor: 'Microsoft' } }, { nameKey: 'DATABRICKS01' }, { nameKey: '75C3D79A32AF495BB4E7766F523E8AD' }, { nameKey: 'X', tags: { Owner: 'Vendor=Databricks' } }])
      expect(matchIgnoreRule(s, rules)).toBeNull();
    expect(matchIgnoreRule({ nameKey: 'X', tags: { Team: 'data' } }, [{ field: 'tag', match: 'team', label: 'any team tag' }])?.label).toBe('any team tag');
  });

  it('a run ignores generated machines – they never land in "to review" – and still creates the real VMs', async () => {
    const stats = await merge([
      databricks(1),
      databricks(2),
      { key: 'aks', name: 'aks-nodepool1-1234-vm0', category: 'azure', virtual: true, raw: { resourceGroup: 'MC_rg_aks_westeurope', tags: {} } },
      { key: 'unknown', name: 'XYZVMAPP01', category: 'azure', virtual: true, raw: { resourceGroup: 'rg-app' } },
      { key: 'real', name: 'MUCVMIGN01', category: 'azure', virtual: true, raw: { resourceGroup: 'rg-app', tags: { Vendor: 'ACME' } } },
    ]);
    expect(stats).toMatchObject({ found: 5, ignored: 3, review: 1, created: 1 });
    expect(await obs(databricks(1).key)).toMatchObject({ state: 'ignored', ignore_rule: 'Azure Databricks cluster node', asset_id: null });
    expect((await obs('aks')).ignore_rule).toContain('AKS');
    expect(await obs('unknown')).toMatchObject({ state: 'review', review_reason: 'unknown_plant', ignore_rule: null });
    expect(await vmByName('MUCVMIGN01')).toBeTruthy();
    expect(await vmByName(normalizeVmName(databricks(1).name).key)).toBeUndefined();
    // the review list and the ignored list say why
    const ignored = (await editor.get('/api/vm-observations?state=ignored').expect(200)).body as VmObservation[];
    expect(ignored.find((o) => o.key === databricks(2).key)?.ignore_rule).toBe('Azure Databricks cluster node');
    expect(((await editor.get('/api/vm-observations?state=review').expect(200)).body as VmObservation[]).some((o) => o.key === databricks(1).key)).toBe(false);
  });

  it('push runs count what the rules ignored', async () => {
    const r = (await admin.put(`/api/vm-sources/${src}/observations`, { items: [{ name: 'aaaabbbbccccddddeeeeffff00001111' }, { name: 'MUCVMIGN02' }], complete: false }).expect(200)).body;
    expect(r).toMatchObject({ status: 'ok', ignored: 1, created: 1 });
    expect((await pool.query('SELECT last_status FROM vm_source WHERE id = $1', [src])).rows[0].last_status).toContain('1 ignored by rule');
  });

  it('saving the rules applies them to what is already stored – and gives findings back when a rule goes', async () => {
    const s = (await viewer.get('/api/vm-settings').expect(200)).body;
    expect(s.ignoreRules).toEqual(DEFAULT_VM_SETTINGS.ignoreRules);
    const without = await admin.put('/api/vm-settings', { ...s, ignoreRules: [] }).expect(200);
    expect(without.body.applied.released).toBeGreaterThanOrEqual(3);
    expect(await obs(databricks(1).key)).toMatchObject({ state: 'review', review_reason: 'unknown_plant', ignore_rule: null });
    const back = await admin.put('/api/vm-settings', { ...s, ignoreRules: [{ field: 'tag', match: 'vendor = databricks', label: '' }] }).expect(200);
    expect(back.body.applied.ignored).toBe(2);
    expect(await obs(databricks(1).key)).toMatchObject({ state: 'ignored', ignore_rule: 'tag: vendor = databricks' });
    expect((await obs('aks')).state).toBe('review');
    // saving the same rules again changes nothing
    expect((await admin.put('/api/vm-settings', { ...s, ignoreRules: [{ field: 'tag', match: 'vendor = databricks', label: '' }] }).expect(200)).body.applied).toEqual({ ignored: 0, released: 0 });
    await admin.put('/api/vm-settings', s).expect(200);
    expect((await obs('aks')).state).toBe('ignored');
  });

  it('new default rules after an update clean up the stored findings on the next scheduler round', async () => {
    await pool.query(`UPDATE vm_observation SET state = 'review', review_reason = 'unknown_plant', ignore_rule = NULL WHERE source_id = $1 AND key = $2`, [src, databricks(1).key]);
    await pool.query(`UPDATE app_setting SET value = '{"rules": "older rules"}' WHERE key = 'vm_inventory_rules_applied'`);
    await runDueVmSources(pool, config, { http: fakeHttp, ldapFactory: fakeLdap, azureToken: async () => 'arm-token' });
    expect((await obs(databricks(1).key)).state).toBe('ignored');
    expect(await applyIgnoreRulesIfChanged(pool)).toBeNull();
  });

  it('decisions by hand stay: ignored by hand, created anyway, linked', async () => {
    const id = (await pool.query('SELECT id FROM vm_observation WHERE source_id = $1 AND key = $2', [src, databricks(1).key])).rows[0].id;
    await editor.post(`/api/vm-observations/${id}/create`, { plant_id: plants.MUC }).expect(201);
    await pool.query(`UPDATE vm_observation SET state = 'ignored', ignore_rule = NULL WHERE source_id = $1 AND key = 'unknown'`, [src]);
    const stats = await merge([databricks(1), { key: 'unknown', name: 'XYZVMAPP01', category: 'azure', virtual: true, raw: { resourceGroup: 'rg-app' } }]);
    expect(stats).toMatchObject({ linked: 1, ignored: 0, review: 0 });
    expect(await obs(databricks(1).key)).toMatchObject({ state: 'linked', ignore_rule: null });
    expect(await obs('unknown')).toMatchObject({ state: 'ignored', ignore_rule: null });
    expect(await applyIgnoreRulesIfChanged(pool, true)).toEqual({ ignored: 0, released: 0 });
  });

  it('rules are validated', async () => {
    const s = (await viewer.get('/api/vm-settings').expect(200)).body;
    await admin.put('/api/vm-settings', { ...s, ignoreRules: [{ field: 'name', match: '([', label: 'x' }] }).expect(400);
    await admin.put('/api/vm-settings', { ...s, ignoreRules: [{ field: 'resource_group', match: '^(a+)+$', label: 'x' }] }).expect(400);
    await admin.put('/api/vm-settings', { ...s, ignoreRules: [{ field: 'owner', match: 'x', label: 'x' }] }).expect(400);
    await admin.put('/api/vm-settings', { ...s, ignoreRules: [{ field: 'tag', match: 'Vendor=(Databricks', label: 'tags are plain text' }] }).expect(200);
    await editor.put('/api/vm-settings', s).expect(403);
  });
});

describe('Checkmk (monitoring)', () => {
  let src = '';
  const cmk = { name: 'Monitoring', kind: 'checkmk', config: { url: 'https://cmk.corp.example.com/prod/', username: 'cmdb' }, secrets: { apiToken: 'cmk-secret' } };
  afterAll(async () => {
    state.cmkOld = false;
    if (src) await admin.del(`/api/vm-sources/${src}`).expect(204);
  });

  it('understands the site address in every usual form and maps host state, services and folder', () => {
    for (const u of ['https://cmk.example.com/prod', 'https://cmk.example.com/prod/', 'https://cmk.example.com/prod/check_mk/', 'https://cmk.example.com/prod/check_mk/api/1.0'])
      expect(checkmkSite(u)).toBe('https://cmk.example.com/prod');
    const now = Math.floor(Date.now() / 1000);
    const down = mapCheckmk({ name: 'mucvmmes01.corp.example.com', address: '10.1.1.1', state: 1, has_been_checked: 1, last_state_change: now - 2 * 86400, num_services_crit: 2, num_services_warn: 0, num_services_unknown: 1, labels: { 'cmk/vsphere_object': 'vm' }, filename: '/wato/muc/hosts.mk', plugin_output: 'CRIT - timeout' }, { settings: DEFAULT_VM_SETTINGS }, 'https://cmk.example.com/prod');
    expect(down).toMatchObject({ key: 'mucvmmes01.corp.example.com', category: 'monitoring', fqdn: 'mucvmmes01.corp.example.com', ip: '10.1.1.1', virtual: true, platform: 'VMware vSphere', power: null, health: 'warn', stale: false });
    expect(down.health_note).toMatch(/^Host DOWN since/);
    expect(Object.fromEntries(down.facts!)).toMatchObject({ Services: '2 CRIT · 1 UNKNOWN', Folder: 'muc', Output: 'CRIT - timeout' });
    expect(down.url).toBe('https://cmk.example.com/prod/check_mk/view.py?view_name=host&host=mucvmmes01.corp.example.com');
    const longDown = mapCheckmk({ name: 'X', state: 2, last_state_change: now - 400 * 86400 }, { settings: DEFAULT_VM_SETTINGS }, 'https://cmk.example.com/prod');
    expect(longDown).toMatchObject({ health: 'warn', stale: true, virtual: null });
    const up = mapCheckmk({ name: 'MUCVMWEB01', state: 0, num_services_crit: 0, num_services_warn: 0, num_services_unknown: 0, labels: { 'cmk/os_family': 'linux' }, filename: '/wato/hosts.mk' }, { settings: DEFAULT_VM_SETTINGS }, 'https://cmk.example.com/prod');
    expect(up).toMatchObject({ health: 'ok', power: 'on', os: 'Linux', stale: false });
    expect(Object.fromEntries(up.facts!)).toMatchObject({ Services: 'all OK', Folder: 'Main' });
  });

  it('needs the site address and an automation user', async () => {
    await admin.post('/api/vm-sources', { ...cmk, config: { url: 'https://cmk.corp.example.com', username: 'cmdb' } }).expect(400);
    await admin.post('/api/vm-sources', { ...cmk, config: { url: 'http://cmk.corp.example.com/prod', username: 'cmdb' } }).expect(400);
    await admin.post('/api/vm-sources', { ...cmk, config: { url: 'https://cmk.corp.example.com/prod' } }).expect(400);
    await editor.post('/api/vm-sources', cmk).expect(403);
  });

  it('"Check connection" signs in as the automation user and reads the hosts', async () => {
    const r = (await admin.post('/api/vm-sources/check', cmk).expect(200)).body;
    expect(r.ok).toBe(true);
    expect(r.target).toBe('cmk.corp.example.com:443');
    expect(r.count).toBe(5);
    const bad = (await admin.post('/api/vm-sources/check', { ...cmk, secrets: { apiToken: 'wrong' } }).expect(200)).body;
    expect(bad.ok).toBe(false);
    expect(bad.steps.find((st: { key: string }) => st.key === 'auth')).toMatchObject({ status: 'failed' });
    expect(bad.steps.find((st: { key: string }) => st.key === 'auth').hint).toContain('Automation user or automation secret is wrong');
  });

  it('a run links monitored VMs, creates new ones by name pattern and leaves other devices alone', async () => {
    src = (await admin.post('/api/vm-sources', cmk).expect(201)).body.id;
    const sent = calls.length;
    const r = await run(src);
    expect(r).toMatchObject({ status: 'ok', found: 5 });
    const req = calls.slice(sent).find((c) => c.url.startsWith(CMK_API))!;
    expect(req.headers?.authorization).toBe('Bearer cmdb cmk-secret');
    expect(req.url).toContain('columns=num_services_crit');
    expect((await observations('MUCVMSQL02')).find((o) => o.source_name === 'Monitoring')).toMatchObject({ state: 'linked', category: 'monitoring' });
    expect((await observations('MUCVMMES01')).find((o) => o.source_name === 'Monitoring')).toMatchObject({ state: 'linked' });
    expect(await vmByName('MUCVMCMK01')).toMatchObject({ type: 'vm' });
    expect((await observations('MUC-PRINTER-07'))[0]).toMatchObject({ state: 'skipped' });
    // the secret is stored encrypted and never returned
    const listed = ((await admin.get('/api/vm-sources').expect(200)).body as VmSource[]).find((x) => x.id === src)!;
    expect(listed.secrets_set).toEqual(['apiToken']);
    expect(JSON.stringify(listed)).not.toContain('cmk-secret');
  });

  it('the VM list shows the monitoring chip and the gaps "not monitored" and "host down"', async () => {
    const l = await list();
    expect(l.active_categories).toContain('monitoring');
    const sql = l.items.find((i) => i.name === 'MUCVMSQL02')!;
    expect(sql.chips.monitoring).toMatchObject({ category: 'monitoring', state: 'ok' });
    const mes = l.items.find((i) => i.name === 'MUCVMMES01')!;
    expect(mes.chips.monitoring.state).toBe('warn');
    expect(mes.gaps).toContain('monitoring_warn');
    const unmonitored = l.items.find((i) => !i.gaps.includes('gone') && i.chips.monitoring.state === 'missing')!;
    expect(unmonitored.gaps).toContain('monitoring_missing');
    expect(l.counts.monitoring_missing).toBeGreaterThan(0);
    // "not monitored on purpose" removes the gap
    const current = (await admin.get(`/api/assets/${unmonitored.id}`).expect(200)).body;
    await admin.put(`/api/assets/${unmonitored.id}`, { ...current, attributes: { ...(current.attributes ?? {}), monitoring_exempt: true } }).expect(200);
    const again = (await list()).items.find((i) => i.id === unmonitored.id)!;
    expect(again.chips.monitoring.state).toBe('na');
    expect(again.gaps).not.toContain('monitoring_missing');
    // the device page has a card for Checkmk with the facts and a link into Checkmk
    const mesId = mes.id;
    const page = (await viewer.get(`/api/vms/${mesId}/sources`).expect(200)).body;
    const card = page.observations.find((o: VmObservation) => o.category === 'monitoring');
    expect(card.data.url).toBe('https://cmk.corp.example.com/prod/check_mk/view.py?view_name=host&host=MUCVMMES01');
    expect(card.data.health_note).toMatch(/^Host DOWN/);
  });

  it('a wrong secret fails with a hint; an older Checkmk without some columns still works', async () => {
    const wrong = await admin.put(`/api/vm-sources/${src}`, { ...cmk, secrets: { apiToken: 'wrong' } }).expect(200);
    expect(wrong.body.secrets_set).toEqual(['apiToken']);
    const failed = await run(src);
    expect(failed.status).toBe('error');
    expect(failed.error).toContain('Automation user or automation secret is wrong');
    await admin.put(`/api/vm-sources/${src}`, cmk).expect(200);
    state.cmkOld = true;
    const old = await run(src);
    expect(old.status).toBe('ok');
    expect(old.warnings.join(' ')).toContain('only name, address and state');
    state.cmkOld = false;
  });
});

describe('Checkmk details: CPU and RAM (Ø 7 days), disk space', () => {
  let src = '';
  const cmk = { name: 'Monitoring details', kind: 'checkmk', config: { url: 'https://cmk.corp.example.com/prod', username: 'cmdb' }, secrets: { apiToken: 'cmk-secret' } };
  const facts = async (name: string) => {
    const o = (await observations(name)).find((x) => x.source_name === 'Monitoring details');
    return Object.fromEntries((o?.data.facts ?? []) as [string, string][]);
  };
  afterAll(async () => {
    state.cmkNoMetrics = false;
    if (src) await admin.del(`/api/vm-sources/${src}`).expect(204);
  });

  it('reads perf data, plugin output and metric curves', () => {
    expect(parsePerfData("util=23.5;90;95;0;100 'C:/ used'=12MB;;;0;100 load1=0,5")).toEqual({
      util: { value: 23.5, unit: '', max: 100 },
      'C:/ used': { value: 12, unit: 'MB', max: 100 },
      load1: { value: 0.5, unit: '', max: null },
    });
    expect(diskOf('Filesystem /', {}, 'Used: 80.00% - 8.00 GiB of 10.0 GiB, trend: 0 B / 24 hours')).toEqual({ name: '/', sizeGb: 10, freeGb: 2, usedPct: 80 });
    expect(diskOf('Filesystem /var', {}, '80.0% used (8.00 of 10.0 GB), trend: …')).toEqual({ name: '/var', sizeGb: 10, freeGb: 2, usedPct: 80 });
    expect(diskOf('Filesystem E:/', parsePerfData('fs_used=1024;;;0;4096 fs_size=4096'), '')).toEqual({ name: 'E:/', sizeGb: 4, freeGb: 3, usedPct: 25 });
    expect(diskOf('Filesystem X', {}, 'no numbers')).toBeNull();
    expect(ramOf({}, 'Total virtual memory: 31.2% - …, RAM: 30.20% - 2.38 GiB of 7.77 GiB')).toEqual({ pct: 30.2, totalGb: 7.8 });
    expect(ramOf(parsePerfData('mem_used=2147483648;;;0;8589934592'), '')).toEqual({ pct: 25, totalGb: 8 });
    expect(curveAverage({ curves: [{ title: 'x', rrd_data: [1, null, 3] }] })).toBe(2);
    expect(curveAverage({ curves: [] })).toBeNull();
    expect(curveAverage({ nothing: true })).toBeNull();
  });

  it('a run adds CPU and RAM as 7-day averages and the free disk space to the VMs – asking the site that monitors each host', async () => {
    src = (await admin.post('/api/vm-sources', cmk).expect(201)).body.id;
    expect(((await admin.get('/api/vm-sources').expect(200)).body as VmSource[]).find((x) => x.id === src)?.config).toMatchObject({ details: true });
    const sent = calls.length;
    const r = await run(src);
    expect(r.status).toBe('ok');
    expect(await facts('MUCVMSQL02')).toMatchObject({
      'CPU Ø 7 days': '20 % · now 23.5 %',
      'RAM Ø 7 days': '65 % · now 52.4 % of 16 GB',
      'Disk C:/': '55 GB free of 100 GB (45 % used)',
      'Disk D:/': '50 GB free of 200 GB (75 % used)',
    });
    // mem_used in bytes → share of the total; the host lives on another site
    expect(await facts('MUCVMMES01')).toMatchObject({ 'CPU Ø 7 days': '50 % · now 80 %', 'RAM Ø 7 days': '50 % · now 50 % of 8 GB' });
    expect((await observations('MUCVMSQL02')).find((x) => x.source_name === 'Monitoring details')?.data.ram_gb).toBe(16);
    // only VMs are asked – not the printer
    const mine = calls.slice(sent);
    expect(mine.some((c) => c.url.includes('/objects/host/muc-printer-07/'))).toBe(false);
    expect(mine.filter((c) => c.url.endsWith('/metric/actions/get/invoke')).every((c) => JSON.parse(c.body!).type === 'single_metric')).toBe(true);
    expect(r.warnings.join(' ')).toContain('CPU, RAM and disk space of 1 host(s) could not be read');
  });

  it('without the metrics API the current values still come; switched off nothing is asked', async () => {
    await pool.query(`UPDATE vm_observation SET data = data - 'details' WHERE source_id = $1`, [src]);
    state.cmkNoMetrics = true;
    const r = await run(src);
    expect(r.status).toBe('ok');
    expect(r.warnings.join(' ')).toContain('the 7-day averages could not be read');
    expect((await facts('MUCVMSQL02'))['CPU Ø 7 days']).toBe('– · now 23.5 %');
    state.cmkNoMetrics = false;
    await admin.put(`/api/vm-sources/${src}`, { ...cmk, config: { ...cmk.config, details: false } }).expect(200);
    const sent = calls.length;
    await run(src);
    expect(calls.slice(sent).some((c) => c.url.includes('/objects/host/') || c.url.includes('/metric/'))).toBe(false);
    expect((await facts('MUCVMSQL02'))['CPU Ø 7 days']).toBeUndefined();
  });

  it('"Check connection" tries the details with one VM', async () => {
    const sent = calls.length;
    const c = (await admin.post('/api/vm-sources/check', cmk).expect(200)).body;
    expect(c.ok).toBe(true);
    expect(calls.slice(sent).filter((x) => x.url.includes('/collections/services')).length).toBe(1);
  });
});

describe('runs: progress, cancel, stuck runs, details kept between runs', () => {
  let src = '';
  const cmk = { name: 'Monitoring runs', kind: 'checkmk', config: { url: 'https://cmk.corp.example.com/prod', username: 'cmdb', details: true }, secrets: { apiToken: 'cmk-secret' } };
  const lastRun = async () => (await pool.query('SELECT * FROM vm_run WHERE source_id = $1 ORDER BY started_at DESC LIMIT 1', [src])).rows[0];
  const untilDone = async () => {
    for (let i = 0; i < 100; i++) {
      const r = await lastRun();
      if (r && r.status !== 'running') return r;
      await new Promise((res) => setTimeout(res, 100));
    }
    throw new Error('run did not finish');
  };
  const svcCalls = (from: number, host: string) => calls.slice(from).filter((c) => c.url.includes(`/objects/host/${encodeURIComponent(host)}/`)).length;
  beforeAll(async () => {
    vmDeps.heartbeatMs = 100;
    src = (await admin.post('/api/vm-sources', cmk).expect(201)).body.id;
  });
  afterAll(async () => {
    state.cmkSlowMs = 0;
    delete vmDeps.heartbeatMs;
    delete vmDeps.detailsBudgetMs;
    await admin.del(`/api/vm-sources/${src}`).expect(204);
  });

  it('fresh CPU / RAM / disk values are kept and not asked again; the ones that failed are tried again', async () => {
    await run(src);
    const sent = calls.length;
    const r = await run(src);
    expect(r.status).toBe('ok');
    expect(svcCalls(sent, 'mucvmsql02.corp.example.com')).toBe(0);
    expect(svcCalls(sent, 'mucvmcmk01')).toBe(1);
    const o = (await observations('MUCVMSQL02')).find((x) => x.source_name === 'Monitoring runs');
    expect(Object.fromEntries(o.data.facts)).toMatchObject({ 'CPU Ø 7 days': '20 % · now 23.5 %' });
    expect(o.data.details.facts.length).toBeGreaterThan(0);
  });

  it('old values are read again, the oldest first – within the time per run', async () => {
    await pool.query(`UPDATE vm_observation SET data = jsonb_set(data, '{details,at}', '"2020-01-01T00:00:00.000Z"') WHERE source_id = $1 AND name_key = 'MUCVMSQL02'`, [src]);
    vmDeps.detailsBudgetMs = 0;
    let sent = calls.length;
    const none = await run(src);
    expect(svcCalls(sent, 'mucvmsql02.corp.example.com')).toBe(0);
    expect(none.warnings.join(' ')).toContain('have no values yet');
    // the old values stay until they are read again
    expect(Object.fromEntries((await observations('MUCVMSQL02')).find((x) => x.source_name === 'Monitoring runs').data.facts)).toMatchObject({ 'CPU Ø 7 days': '20 % · now 23.5 %' });
    delete vmDeps.detailsBudgetMs;
    sent = calls.length;
    await run(src);
    expect(svcCalls(sent, 'mucvmsql02.corp.example.com')).toBe(1);
  });

  it('the card shows the progress; "Cancel" stops a run – nothing of it is stored', async () => {
    await admin.post(`/api/vm-sources/${src}/cancel`).expect(409);
    await pool.query(`UPDATE vm_observation SET data = data - 'details' WHERE source_id = $1`, [src]);
    state.cmkSlowMs = 400;
    await admin.post(`/api/vm-sources/${src}/run`).expect(202);
    await admin.post(`/api/vm-sources/${src}/run`).expect(409);
    let progress = '';
    for (let i = 0; i < 40 && !progress.startsWith('Checkmk: CPU'); i++) {
      await new Promise((res) => setTimeout(res, 50));
      const s = ((await admin.get('/api/vm-sources').expect(200)).body as VmSource[]).find((x) => x.id === src)!;
      progress = s.last_run?.progress ?? '';
    }
    expect(progress).toMatch(/^Checkmk: CPU \/ RAM \/ disk \d+ \/ \d+ VMs$/);
    expect((await admin.post(`/api/vm-sources/${src}/cancel`).expect(200)).body).toMatchObject({ cancelling: 1 });
    const r = await untilDone();
    expect(r).toMatchObject({ status: 'error', error: 'Cancelled by an administrator', progress: null });
    state.cmkSlowMs = 0;
  });

  it('a run that stopped without finishing (restart) does not block the source', async () => {
    const { rows } = await pool.query(`INSERT INTO vm_run (source_id, trigger, started_at, heartbeat_at) VALUES ($1, 'manual', now(), now() - interval '6 minutes') RETURNING id`, [src]);
    const s = ((await admin.get('/api/vm-sources').expect(200)).body as VmSource[]).find((x) => x.id === src)!;
    expect(s.last_run).toMatchObject({ id: rows[0].id, status: 'error' });
    expect(s.last_run?.error).toContain('Interrupted');
    // a run of an older version without heartbeat counts by its start
    await pool.query(`INSERT INTO vm_run (source_id, trigger, started_at) VALUES ($1, 'manual', now() - interval '20 minutes')`, [src]);
    expect((await run(src)).status).toBe('ok');
  });
});
