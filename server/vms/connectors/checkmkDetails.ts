import type { CheckmkVmConfig } from '../../../shared/vms';
import { defaultHttp, excerpt, networkHint, type HttpResponse } from '../http';
import { str, type CollectOptions } from './types';

/**
 * Details of a Checkmk host for the VM page: CPU and RAM as an average of the last 7 days and the current disk space.
 * Per host: its services (current values from perf data / output) and two metric queries (7-day averages).
 * Everything is read only; a failing part becomes a warning of the run, never an error.
 */

export interface CheckmkDisk {
  name: string;
  sizeGb: number;
  freeGb: number;
  usedPct: number;
}

export interface CheckmkDetails {
  cpuNow: number | null;
  cpuAvg7d: number | null;
  ramNowPct: number | null;
  ramAvg7dPct: number | null;
  ramTotalGb: number | null;
  disks: CheckmkDisk[];
}

/** One value of Checkmk perf data: "name=value[unit];warn;crit;min;max" */
export interface PerfValue {
  value: number;
  unit: string;
  max: number | null;
}

/** "util=8.3;90;95;0;100 'C:/ used'=12MB;;;0;100" → { util: …, 'C:/ used': … } */
export function parsePerfData(text: string | null | undefined): Record<string, PerfValue> {
  const out: Record<string, PerfValue> = {};
  if (!text) return out;
  const re = /(?:'([^']+)'|([^\s=']+))=([-\d.,]+)([a-zA-Z%]*)((?:;[^;\s]*){0,4})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    const name = m[1] ?? m[2];
    const value = Number(m[3].replace(',', '.'));
    if (!name || !Number.isFinite(value)) continue;
    const parts = m[5].split(';');
    const max = parts[4] !== undefined && parts[4] !== '' ? Number(parts[4].replace(',', '.')) : null;
    out[name] = { value, unit: m[4], max: max !== null && Number.isFinite(max) ? max : null };
  }
  return out;
}

const UNIT: Record<string, number> = { B: 1, KB: 1024, KIB: 1024, MB: 1024 ** 2, MIB: 1024 ** 2, GB: 1024 ** 3, GIB: 1024 ** 3, TB: 1024 ** 4, TIB: 1024 ** 4, PB: 1024 ** 5, PIB: 1024 ** 5 };
const toGb = (value: number, unit: string) => (value * (UNIT[unit.toUpperCase()] ?? 0)) / 1024 ** 3;
const round = (n: number, d = 1) => Math.round(n * 10 ** d) / 10 ** d;

/** "Used: 45.12% - 22.5 GiB of 50.0 GiB" (2.x) or "45.1% used (22.5 of 50.0 GB)" (older) */
function diskFromOutput(output: string): { usedPct: number; sizeGb: number } | null {
  const a = /Used:\s*([\d.]+)\s*%\s*-\s*[\d.]+\s*[KMGTP]?i?B\s+of\s+([\d.]+)\s*([KMGTP]?i?B)/i.exec(output);
  if (a) return { usedPct: Number(a[1]), sizeGb: toGb(Number(a[2]), a[3]) };
  const b = /([\d.]+)\s*%\s*used\s*\([\d.]+\s*of\s*([\d.]+)\s*([KMGTP]?i?B)\)/i.exec(output);
  if (b) return { usedPct: Number(b[1]), sizeGb: toGb(Number(b[2]), b[3]) };
  return null;
}

export function diskOf(description: string, perf: Record<string, PerfValue>, output: string): CheckmkDisk | null {
  const name = description.replace(/^Filesystem\s+/i, '').trim() || description;
  const fromOutput = diskFromOutput(output);
  if (fromOutput && fromOutput.sizeGb > 0) {
    const free = fromOutput.sizeGb * (1 - fromOutput.usedPct / 100);
    return { name, sizeGb: round(fromOutput.sizeGb), freeGb: round(free), usedPct: round(fromOutput.usedPct) };
  }
  // perf data: fs_used / fs_size in MiB (without unit) or with a unit
  const used = perf.fs_used;
  const size = perf.fs_size ?? (used?.max ? { value: used.max, unit: used.unit, max: null } : undefined);
  if (!used || !size || !size.value) return null;
  const gb = (p: PerfValue) => (p.unit ? toGb(p.value, p.unit) : p.value / 1024);
  const sizeGb = gb(size);
  const usedGb = gb(used);
  if (!(sizeGb > 0)) return null;
  return { name, sizeGb: round(sizeGb), freeGb: round(Math.max(0, sizeGb - usedGb)), usedPct: round((usedGb / sizeGb) * 100) };
}

/** RAM from "RAM: 52.37% - 8.38 GiB of 16.0 GiB" or from perf data */
export function ramOf(perf: Record<string, PerfValue>, output: string): { pct: number | null; totalGb: number | null } {
  const m = /RAM:\s*([\d.]+)\s*%\s*-\s*[\d.]+\s*[KMGTP]?i?B\s+of\s+([\d.]+)\s*([KMGTP]?i?B)/i.exec(output);
  if (m) return { pct: round(Number(m[1])), totalGb: round(toGb(Number(m[2]), m[3])) };
  const used = perf.mem_used;
  const total = perf.mem_total?.value ?? used?.max ?? null;
  const pct = perf.mem_used_percent?.value ?? (used && total ? (used.value / total) * 100 : null);
  return { pct: pct === null ? null : round(pct), totalGb: total ? round(total / 1024 ** 3) : null };
}

export function cpuOf(perf: Record<string, PerfValue>, output: string): number | null {
  const m = /Total CPU:\s*([\d.]+)\s*%/i.exec(output);
  if (m) return round(Number(m[1]));
  return perf.util ? round(perf.util.value) : null;
}

const isCpu = (d: string) => /^CPU utili[sz]ation$/i.test(d);
const isMemory = (d: string) => /^Memory( and pagefile)?$/i.test(d);
const isDisk = (d: string) => /^Filesystem\s/i.test(d);

/** Average of the data points of the first curve that has numbers (nulls are gaps) */
export function curveAverage(json: unknown): number | null {
  const curves = (json && typeof json === 'object' ? (json as Record<string, unknown>).curves : null) as unknown;
  if (!Array.isArray(curves)) return null;
  for (const c of curves) {
    if (!c || typeof c !== 'object') continue;
    const series = Object.values(c as Record<string, unknown>).find((v) => Array.isArray(v) && v.some((x) => typeof x === 'number')) as unknown[] | undefined;
    if (!series) continue;
    const nums = series.filter((x): x is number => typeof x === 'number' && Number.isFinite(x));
    if (nums.length) return round(nums.reduce((a, b) => a + b, 0) / nums.length);
  }
  return null;
}

/** Runs fn for every item, at most n at the same time, until stop() says so */
async function inParallel<T>(items: T[], n: number, fn: (t: T) => Promise<void>, stop: () => boolean = () => false) {
  let i = 0;
  await Promise.all(
    Array.from({ length: Math.min(n, items.length) }, async () => {
      while (i < items.length && !stop()) await fn(items[i++]);
    }),
  );
}

const pad = (n: number) => String(n).padStart(2, '0');
/** 2026-12-11T12:00:00 (UTC, without milliseconds – Checkmk refuses them) */
const stamp = (d: Date) => `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}T${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;

/** A part (services or metrics) that fails for the first hosts is switched off for this run */
class Breaker {
  ok = 0;
  failed = 0;
  first: string | null = null;
  get open() {
    return this.ok === 0 && this.failed >= 5;
  }
  fail(reason: string) {
    this.failed++;
    this.first ??= reason;
  }
}

/**
 * Reads the details for the given hosts. sites: host (lower case) → Checkmk site that monitors it
 * (default: the site of the URL). Returns the details per host (lower case) and warnings.
 */
export async function readCheckmkDetails(
  cfg: CheckmkVmConfig,
  hosts: { name: string; site: string | null }[],
  defaultSite: string,
  opts: CollectOptions,
  deadline = Number.POSITIVE_INFINITY,
): Promise<{ details: Map<string, CheckmkDetails>; warnings: string[] }> {
  const http = opts.deps.http ?? defaultHttp;
  const api = `${cfg.url.replace(/\/+$/, '').replace(/\/check_mk(\/.*)?$/i, '')}/check_mk/api/1.0`;
  const auth = { authorization: `Bearer ${cfg.username} ${opts.secrets.apiToken}` };
  const details = new Map<string, CheckmkDetails>();
  const warnings: string[] = [];
  const services = new Breaker();
  const metrics = new Breaker();
  const end = new Date();
  const start = new Date(end.getTime() - 7 * 86_400_000);
  const call = async (url: string, body?: unknown): Promise<HttpResponse | string> => {
    try {
      return await http({ url, method: body ? 'POST' : 'GET', ca: cfg.caPem, headers: { ...auth, ...(body ? { 'content-type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined, timeoutMs: 30_000 });
    } catch (err) {
      return `${(err as Error).message}${networkHint(err) ? ` – ${networkHint(err)}` : ''}`;
    }
  };
  const average = async (host: { name: string; site: string | null }, service: string, metric: string): Promise<number | null> => {
    if (metrics.open) return null;
    const res = await call(`${api}/domain-types/metric/actions/get/invoke`, {
      type: 'single_metric',
      time_range: { start: stamp(start), end: stamp(end) },
      reduce: 'average',
      site: host.site ?? defaultSite,
      host_name: host.name,
      service_description: service,
      metric_id: metric,
    });
    if (typeof res === 'string' || res.status >= 400) {
      metrics.fail(typeof res === 'string' ? res : `HTTP ${res.status} ${excerpt(res.text, 200)}`);
      return null;
    }
    let json: unknown = null;
    try {
      json = JSON.parse(res.text);
    } catch {
      metrics.fail(`not JSON: ${excerpt(res.text, 120)}`);
      return null;
    }
    metrics.ok++;
    return curveAverage(json);
  };

  let done = 0;
  const stop = () => Date.now() >= deadline || !!opts.cancelled?.();
  await inParallel(hosts, 6, async (host) => {
    done++;
    if (done % 10 === 0 || done === hosts.length) opts.progress?.(`Checkmk: CPU / RAM / disk ${done} / ${hosts.length} VMs`);
    if (services.open) return;
    const res = await call(`${api}/objects/host/${encodeURIComponent(host.name)}/collections/services?columns=description&columns=perf_data&columns=plugin_output&columns=state`);
    if (typeof res === 'string' || res.status >= 400) {
      services.fail(typeof res === 'string' ? res : `HTTP ${res.status} ${excerpt(res.text, 200)}`);
      return;
    }
    let rows: Record<string, unknown>[] = [];
    try {
      const json = JSON.parse(res.text) as { value?: { extensions?: Record<string, unknown> }[] };
      rows = (json.value ?? []).map((v) => v.extensions ?? {});
    } catch {
      services.fail(`not JSON: ${excerpt(res.text, 120)}`);
      return;
    }
    services.ok++;
    const d: CheckmkDetails = { cpuNow: null, cpuAvg7d: null, ramNowPct: null, ramAvg7dPct: null, ramTotalGb: null, disks: [] };
    let cpuService: string | null = null;
    let memService: { name: string; metric: string; totalGb: number | null } | null = null;
    for (const r of rows) {
      const desc = str(r.description) ?? '';
      const perf = parsePerfData(str(r.perf_data));
      const output = str(r.plugin_output) ?? '';
      if (isCpu(desc)) {
        cpuService = desc;
        d.cpuNow = cpuOf(perf, output);
      } else if (isMemory(desc)) {
        const ram = ramOf(perf, output);
        d.ramNowPct = ram.pct;
        d.ramTotalGb = ram.totalGb;
        memService = { name: desc, metric: perf.mem_used_percent ? 'mem_used_percent' : 'mem_used', totalGb: ram.totalGb };
      } else if (isDisk(desc)) {
        const disk = diskOf(desc, perf, output);
        if (disk) d.disks.push(disk);
      }
    }
    d.disks.sort((a, b) => a.name.localeCompare(b.name));
    if (cpuService) d.cpuAvg7d = await average(host, cpuService, 'util');
    if (memService) {
      const avg = await average(host, memService.name, memService.metric);
      // mem_used is in bytes – as a share of the total
      d.ramAvg7dPct = avg === null ? null : memService.metric === 'mem_used_percent' ? avg : memService.totalGb ? round((avg / 1024 ** 3 / memService.totalGb) * 100) : null;
    }
    details.set(host.name.toLowerCase(), d);
  }, stop);

  if (services.failed && !services.ok) warnings.push(`Checkmk: CPU, RAM and disk space could not be read (${services.first ?? 'unknown'})`);
  else if (services.failed) warnings.push(`Checkmk: CPU, RAM and disk space of ${services.failed} host(s) could not be read (e.g. ${services.first})`);
  if (metrics.failed && !metrics.ok)
    warnings.push(`Checkmk: the 7-day averages could not be read (${metrics.first ?? 'unknown'}) – the metrics API needs Checkmk 2.2 or newer`);
  else if (metrics.failed) warnings.push(`Checkmk: the 7-day averages of ${metrics.failed} service(s) could not be read (e.g. ${metrics.first})`);
  return { details, warnings };
}

/** Facts for the VM page */
export function detailFacts(d: CheckmkDetails): [string, string][] {
  const facts: [string, string][] = [];
  const pct = (n: number | null) => (n === null ? '–' : `${n.toLocaleString('en-US', { maximumFractionDigits: 1 })} %`);
  if (d.cpuAvg7d !== null || d.cpuNow !== null) facts.push(['CPU Ø 7 days', `${pct(d.cpuAvg7d)}${d.cpuNow !== null ? ` · now ${pct(d.cpuNow)}` : ''}`]);
  if (d.ramAvg7dPct !== null || d.ramNowPct !== null)
    facts.push(['RAM Ø 7 days', `${pct(d.ramAvg7dPct)}${d.ramNowPct !== null ? ` · now ${pct(d.ramNowPct)}` : ''}${d.ramTotalGb ? ` of ${d.ramTotalGb} GB` : ''}`]);
  for (const disk of d.disks.slice(0, 8)) facts.push([`Disk ${disk.name}`, `${disk.freeGb} GB free of ${disk.sizeGb} GB (${disk.usedPct} % used)`]);
  if (d.disks.length > 8) facts.push(['More disks', `${d.disks.length - 8} more`]);
  return facts;
}

