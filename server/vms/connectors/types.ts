import type { VmFinding, VmSettings, VmSourceSecrets } from '../../../shared/vms';
import type { LdapFactory } from '../../discovery/ad';
import type { HttpClient } from '../http';

/** Replaceable network access (tests run without network) */
export interface VmDeps {
  http?: HttpClient;
  ldapFactory?: LdapFactory;
  /** Azure access token for https://management.azure.com/.default */
  azureToken?: (cfg: import('../../../shared/vms').AzureVmConfig, secrets: VmSourceSecrets) => Promise<string>;
  /** DNS / TCP / TLS checks of "Check connection" */
  netProbe?: import('../check').NetProbe;
  /** time per run for per-VM details (default 8 minutes) */
  detailsBudgetMs?: number;
  /** how often a run writes its heartbeat and looks for "cancel" (default 5 s) */
  heartbeatMs?: number;
}

export interface CollectOptions {
  settings: VmSettings;
  secrets: VmSourceSecrets;
  deps: VmDeps;
  /** "Check connection": only the first page */
  probe?: boolean;
  /** names (normalised) of the VMs in the CMDB – sources that read per-VM details only ask for these */
  vmNames?: Set<string>;
  /** details of the last runs per finding key – fresh ones are kept instead of being read again */
  previousDetails?: Map<string, { at: string; facts: [string, string][] }>;
  /** what the run is doing (shown on the source card) */
  progress?: (text: string) => void;
  /** an administrator clicked "Cancel" */
  cancelled?: () => boolean;
}

export interface CollectResult {
  found: VmFinding[];
  warnings: string[];
  /** part of the data could not be read – do not mark unreported VMs as missing */
  partial?: boolean;
}

export const daysAgo = (iso: string | null | undefined, now = Date.now()): number | null => {
  if (!iso) return null;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : Math.floor((now - t) / 86_400_000);
};

export const fmtDay = (iso: string | null | undefined): string => {
  if (!iso) return '–';
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return '–';
  const d = new Date(t);
  return `${String(d.getUTCDate()).padStart(2, '0')}.${String(d.getUTCMonth() + 1).padStart(2, '0')}.${d.getUTCFullYear()}`;
};

export const ago = (iso: string | null | undefined): string => {
  const d = daysAgo(iso);
  if (d === null) return 'never';
  if (d <= 0) return 'today';
  return d === 1 ? '1 day ago' : `${d} days ago`;
};

/** First non-empty value of several possible field names */
export function pick(o: Record<string, unknown> | null | undefined, ...keys: string[]): unknown {
  if (!o) return undefined;
  for (const k of keys) {
    const v = k.split('.').reduce<unknown>((acc, part) => (acc && typeof acc === 'object' ? (acc as Record<string, unknown>)[part] : undefined), o);
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return undefined;
}

export const str = (v: unknown): string | null => (v === undefined || v === null || v === '' ? null : String(v));
export const num = (v: unknown): number | null => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : null;
};

/** Epoch milliseconds, epoch seconds or a date string → ISO */
export function toIso(v: unknown): string | null {
  if (v === undefined || v === null || v === '' || v === '--' || v === '-') return null;
  if (typeof v === 'number' || /^\d+$/.test(String(v))) {
    const n = Number(v);
    if (n <= 0) return null;
    const ms = n > 1e12 ? n : n * 1000;
    return new Date(ms).toISOString();
  }
  const t = Date.parse(String(v));
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}
