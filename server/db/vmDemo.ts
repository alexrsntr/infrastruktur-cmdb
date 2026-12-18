import type { Pool } from 'pg';
import type { VmCategory, VmFinding, VmPlatform } from '../../shared/vms';
import { ingestFindings } from '../vms/service';

/**
 * Demo data for the VM inventory (Windows test package, `npm run db:seed`): push sources that stand in for
 * Active Directory, Azure Arc, Azure, patch management and backup, with fictitious findings – gaps and
 * review cases included. Push sources never contact anything, "Sync now" skips them.
 */

const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY).toISOString();
const date = (iso: string) => {
  const d = new Date(iso);
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${d.getUTCFullYear()}`;
};
const daysText = (days: number) => (days <= 0 ? 'today' : days === 1 ? '1 day ago' : `${days} days ago`);

interface DemoVm {
  name: string;
  os: string;
  platform: VmPlatform;
  plant: string;
  domain?: string;
  ip?: string;
  vcpu?: number;
  ram?: number;
  /** which sources know it, with an optional problem */
  ad?: 'ok' | 'stale';
  arc?: 'ok' | 'offline';
  azure?: boolean;
  patch?: 'ok' | 'silent' | 'critical';
  backup?: 'ok' | 'old' | 'unprotected';
  /** monitoring (Checkmk) */
  mon?: 'ok' | 'down';
}

const windows = (os: string) => /windows/i.test(os);
const HW: Record<VmPlatform, [string, string]> = {
  'VMware vSphere': ['VMware, Inc.', 'VMware7,1'],
  'Hyper-V': ['Microsoft Corporation', 'Virtual Machine'],
  'HPE VM Essentials': ['QEMU', 'Standard PC (Q35 + ICH9, 2009)'],
  Azure: ['Microsoft Corporation', 'Virtual Machine'],
  'Google Cloud': ['Google', 'Google Compute Engine'],
  Other: ['', ''],
};
const RUBRIK_TYPE: Record<VmPlatform, string> = {
  'VMware vSphere': 'vSphere VM',
  'Hyper-V': 'Hyper-V VM',
  'HPE VM Essentials': 'Nutanix AHV VM',
  Azure: 'Azure VM',
  'Google Cloud': 'GCP instance',
  Other: 'VM',
};

function finding(vm: DemoVm, category: VmCategory, extra: Partial<VmFinding> = {}): VmFinding {
  const fqdn = vm.domain ? `${vm.name.toLowerCase()}.${vm.domain}` : null;
  const base = { key: `demo:${category}:${vm.name.toLowerCase()}`, name: vm.name, category, fqdn, os: vm.os, ip: vm.ip ?? null };
  switch (category) {
    case 'ad': {
      const days = vm.ad === 'stale' ? 140 : 1 + (vm.name.length % 5);
      const logon = ago(days);
      return {
        ...base,
        ip: null,
        virtual: null,
        last_activity: logon,
        health: vm.ad === 'stale' ? 'warn' : 'ok',
        stale: vm.ad === 'stale',
        health_note: vm.ad === 'stale' ? `Last logon ${daysText(days)}` : null,
        facts: [
          ['OU', `Servers › ${vm.plant} › ${vm.platform === 'Azure' ? 'Azure' : 'Production'}`],
          ['Operating system', vm.os],
          ['Last logon', `${date(logon)} (${daysText(days)})`],
          ['Domain', vm.domain ?? 'corp.example.com'],
        ],
        ...extra,
      };
    }
    case 'arc': {
      const [man, model] = HW[vm.platform];
      const offline = vm.arc === 'offline';
      const since = ago(offline ? 9 : 40);
      return {
        ...base,
        platform: vm.platform,
        virtual: true,
        vcpu: vm.vcpu ?? null,
        ram_gb: vm.ram ?? null,
        power: offline ? 'off' : 'on',
        health: offline ? 'warn' : 'ok',
        health_note: offline ? `Disconnected since ${date(since)} (${daysText(9)})` : null,
        last_activity: offline ? since : new Date().toISOString(),
        facts: [
          ['Status', `${offline ? 'Disconnected' : 'Connected'} since ${date(since)}`],
          ['Hardware', `${man} · ${model}`],
          ['Platform', vm.platform],
          ['Cores / RAM', `${vm.vcpu ?? '–'} / ${vm.ram ? `${vm.ram} GB` : '–'}`],
          ['Agent version', '1.48'],
          ['Resource group', `rg-arc-${vm.plant.toLowerCase()} (westeurope)`],
        ],
        ...extra,
      };
    }
    case 'azure':
      return {
        ...base,
        key: `demo:azure:/subscriptions/demo/resourcegroups/rg-${vm.plant.toLowerCase()}/providers/microsoft.compute/virtualmachines/${vm.name.toLowerCase()}`,
        platform: 'Azure',
        virtual: true,
        power: 'on',
        health: 'ok',
        last_activity: new Date().toISOString(),
        cloud_id: `/subscriptions/demo/resourcegroups/rg-${vm.plant.toLowerCase()}/providers/microsoft.compute/virtualmachines/${vm.name.toLowerCase()}`,
        facts: [
          ['Size', 'Standard_D4s_v5'],
          ['Power state', 'VM running'],
          ['Region', 'westeurope'],
          ['Resource group', `rg-${vm.plant.toLowerCase()}-prod`],
          ['Subscription', 'Production (demo)'],
        ],
        ...extra,
      };
    case 'patch': {
      const days = vm.patch === 'silent' ? 52 : 0;
      const contact = new Date(Date.now() - (days * DAY || 35 * 60_000)).toISOString();
      const critical = vm.patch === 'critical' ? 2 : 0;
      return {
        ...base,
        virtual: null,
        last_activity: contact,
        health: vm.patch === 'silent' || critical ? 'warn' : 'ok',
        stale: vm.patch === 'silent',
        health_note: vm.patch === 'silent' ? `Agent last contact ${daysText(days)}` : critical ? `${critical} critical patch(es) missing` : null,
        facts: [
          ['Agent last contact', `${date(contact)} (${days ? daysText(days) : 'today'})`],
          ['Missing patches', critical ? `${critical + 3} (${critical} critical)` : '0'],
          ['Patch health', critical ? 'Highly vulnerable' : 'Healthy'],
          ['Reported OS', vm.os],
          ['Domain', 'CORP'],
        ],
        ...extra,
      };
    }
    case 'backup': {
      const unprotected = vm.backup === 'unprotected';
      const snapDays = vm.backup === 'old' ? 4 : 0;
      const snap = ago(snapDays);
      return {
        ...base,
        key: `demo:backup:${RUBRIK_TYPE[vm.platform]}:${vm.name.toLowerCase()}`,
        ip: null,
        os: null,
        platform: vm.platform,
        virtual: true,
        health: unprotected ? 'bad' : vm.backup === 'old' ? 'warn' : 'ok',
        health_note: unprotected ? 'Not protected – no SLA domain assigned' : vm.backup === 'old' ? `Last snapshot ${daysText(snapDays)}` : null,
        facts: [
          ['Object type', RUBRIK_TYPE[vm.platform]],
          ['SLA domain', unprotected ? 'none' : vm.name.includes('SQL') || vm.name.includes('dc') ? 'Gold (daily, 30 days)' : 'Silver (daily, 14 days)'],
          ['Last snapshot', unprotected ? '–' : `${date(snap)} (${daysText(snapDays)})`],
        ],
        ...extra,
      };
    }
    case 'monitoring': {
      const down = vm.mon === 'down';
      const since = ago(down ? 2 : 41);
      return {
        ...base,
        virtual: null,
        power: down ? null : 'on',
        health: down ? 'warn' : 'ok',
        health_note: down ? `Host DOWN since ${date(since)} (${daysText(2)})` : null,
        last_activity: down ? null : new Date().toISOString(),
        facts: [
          ['Host state', `${down ? 'DOWN' : 'UP'} since ${date(since)}`],
          ['Services', down ? '1 CRIT' : vm.name.includes('SQL') ? '1 WARN' : 'all OK'],
          ['Folder', `${vm.plant.toLowerCase()}/servers`],
          ['Address', vm.ip ?? vm.name.toLowerCase()],
          ...demoMetrics(vm),
        ],
        ...extra,
      };
    }
    default:
      return { ...base, ...extra };
  }
}

/** CPU / RAM averages and disk space as the Checkmk source shows them (stable per VM) */
function demoMetrics(vm: DemoVm): [string, string][] {
  const h = [...vm.name].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 9973, 7);
  const ram = vm.ram ?? 8;
  const cpu = 4 + (h % 38);
  const mem = 35 + (h % 50);
  const size = vm.name.includes('SQL') || vm.name.includes('FS') ? 500 : 100;
  const used = 30 + ((h * 7) % 62);
  const facts: [string, string][] = [
    ['CPU Ø 7 days', `${cpu} % · now ${Math.max(1, cpu + (h % 11) - 5)} %`],
    ['RAM Ø 7 days', `${mem} % · now ${Math.min(99, mem + (h % 9) - 4)} % of ${ram} GB`],
    [windows(vm.os) ? 'Disk C:/' : 'Disk /', `${Math.round(size * (1 - used / 100))} GB free of ${size} GB (${used} % used)`],
  ];
  if (windows(vm.os) && size > 100) facts.push(['Disk D:/', `${Math.round(1000 * (1 - 0.41))} GB free of 1000 GB (41 % used)`]);
  return facts;
}

/** Seed VMs (documented by hand before) and new VMs that follow the naming convention */
function demoVms(existing: { name: string; os: string | null; plant: string }[]): DemoVm[] {
  const vmware = new Set(['MUC', 'HAM', 'CHI']);
  const vms: DemoVm[] = existing.map((e, i) => {
    const platform: VmPlatform = vmware.has(e.plant) ? 'VMware vSphere' : 'Hyper-V';
    const os = e.os ?? 'Windows Server 2022';
    const vm: DemoVm = { name: e.name, os, platform, plant: e.plant, domain: 'example.local', vcpu: 2 + (i % 4) * 2, ram: 8 * (1 + (i % 4)), ad: windows(os) ? 'ok' : undefined, arc: 'ok', patch: 'ok', backup: 'ok', mon: 'ok' };
    // a few realistic gaps
    if (/^cgn-print01$|^sin-mon01$/i.test(e.name)) vm.arc = undefined;
    if (/^ham-fs01$/i.test(e.name)) vm.patch = 'silent';
    if (/^prg-mes01$/i.test(e.name)) vm.patch = undefined;
    if (/^muc-print01$|^chi-mes01$/i.test(e.name)) vm.backup = undefined;
    if (/^ham-dc01$/i.test(e.name)) vm.backup = 'old';
    if (/^muc-web-dev01$/i.test(e.name)) vm.backup = undefined;
    if (/^muc-web-dev01$|^cgn-print01$/i.test(e.name)) vm.mon = undefined;
    return vm;
  });
  const d = 'corp.example.com';
  vms.push(
    { name: 'MUCVMMES01', os: 'Windows Server 2022 Datacenter', platform: 'VMware vSphere', plant: 'MUC', domain: d, ip: '10.10.20.31', vcpu: 4, ram: 16, ad: 'ok', arc: 'offline', patch: 'critical', backup: 'old', mon: 'down' },
    { name: 'MUCVMSQL02', os: 'Windows Server 2019 Datacenter', platform: 'VMware vSphere', plant: 'MUC', domain: d, ip: '10.10.20.32', vcpu: 8, ram: 64, ad: 'ok', arc: 'ok', patch: 'ok', mon: 'ok' },
    { name: 'MUCVMTST01', os: 'Rocky Linux 9', platform: 'HPE VM Essentials', plant: 'MUC', ip: '10.10.21.40', vcpu: 2, ram: 8, patch: 'ok', backup: 'ok' },
    { name: 'MUCVMAZ01', os: 'Windows Server 2022 Datacenter Azure Edition', platform: 'Azure', plant: 'MUC', domain: d, ip: '10.20.4.11', ad: 'ok', azure: true, patch: 'ok', backup: 'ok', mon: 'ok' },
    { name: 'HAMVMFS01', os: 'Windows Server 2022 Standard', platform: 'Hyper-V', plant: 'HAM', domain: d, vcpu: 2, ram: 8, ad: 'ok', arc: 'ok', patch: 'ok', backup: 'ok', mon: 'ok' },
    { name: 'CGNVMMES01', os: 'Windows Server 2016 Standard', platform: 'Hyper-V', plant: 'CGN', domain: d, vcpu: 4, ram: 16, ad: 'ok', arc: 'ok', patch: 'silent', backup: 'ok', mon: 'ok' },
    { name: 'PRGVMPRT01', os: 'Windows Server 2019 Standard', platform: 'VMware vSphere', plant: 'PRG', domain: d, ad: 'stale' },
    { name: 'CHIVMDC02', os: 'Windows Server 2022 Datacenter', platform: 'VMware vSphere', plant: 'CHI', domain: d, vcpu: 4, ram: 8, ad: 'ok', arc: 'ok', patch: 'ok', backup: 'unprotected', mon: 'ok' },
    { name: 'SINVMAPP03', os: 'Windows Server 2022 Standard', platform: 'Hyper-V', plant: 'SIN', domain: d, vcpu: 4, ram: 16, ad: 'ok', arc: 'offline', patch: 'ok', backup: 'ok', mon: 'ok' },
    { name: 'MUCVMANA01', os: 'Debian 12', platform: 'Google Cloud', plant: 'MUC', vcpu: 8, ram: 32, arc: 'ok', patch: 'ok', backup: 'ok', mon: 'ok' },
    // review cases
    { name: 'XQZVMAPP01', os: 'Windows Server 2022 Standard', platform: 'VMware vSphere', plant: 'XQZ', domain: d, ad: 'ok', backup: 'ok' },
  );
  return vms;
}

export const VM_DEMO_SOURCES: { name: string; category: VmCategory; filter: (vm: DemoVm) => boolean }[] = [
  { name: 'Active Directory – corp (demo)', category: 'ad', filter: (vm) => !!vm.ad },
  { name: 'Azure Arc (demo)', category: 'arc', filter: (vm) => !!vm.arc },
  { name: 'Azure VMs (demo)', category: 'azure', filter: (vm) => !!vm.azure },
  { name: 'Patch management (demo)', category: 'patch', filter: (vm) => !!vm.patch },
  { name: 'Backup (demo)', category: 'backup', filter: (vm) => !!vm.backup },
  { name: 'Monitoring (demo)', category: 'monitoring', filter: (vm) => !!vm.mon },
];

export async function seedVmDemo(pool: Pool): Promise<{ sources: number; findings: number }> {
  await pool.query(`DELETE FROM vm_source WHERE name LIKE '%(demo)'`);
  const { rows } = await pool.query<{ name: string; os: string | null; plant: string }>(
    `SELECT a.name, a.os, p.code AS plant FROM asset a JOIN plant p ON p.id = a.plant_id WHERE a.type = 'vm' ORDER BY p.code, a.name`,
  );
  const vms = demoVms(rows);
  let findings = 0;
  for (const s of [
    ...VM_DEMO_SOURCES,
    // the same name in a second domain and a renamed backup copy → "To review"
    { name: 'Active Directory – plant (demo)', category: 'ad' as VmCategory, filter: () => false },
  ]) {
    const { rows: src } = await pool.query<{ id: string }>(
      `INSERT INTO vm_source (name, kind, enabled, auto_create, schedule_hours, config) VALUES ($1, 'push', true, true, 0, $2) RETURNING id`,
      [s.name, JSON.stringify({ category: s.category })],
    );
    let list = vms.filter(s.filter).map((vm) => finding(vm, s.category));
    if (s.name === 'Active Directory – plant (demo)')
      list = [finding({ name: 'MUCVMSQL02', os: 'Windows Server 2016 Standard', platform: 'VMware vSphere', plant: 'MUC', domain: 'plant.example.local', ad: 'ok' }, 'ad', { key: 'demo:ad2:mucvmsql02' })];
    if (s.category === 'backup')
      list.push(finding({ name: 'MUCVMMES01 (old)', os: 'Windows Server 2022 Datacenter', platform: 'VMware vSphere', plant: 'MUC', backup: 'ok' }, 'backup', { key: 'demo:backup:copy-mucvmmes01' }));
    findings += list.length;
    await ingestFindings(pool, src[0].id, list, true);
  }
  return { sources: VM_DEMO_SOURCES.length + 1, findings };
}
