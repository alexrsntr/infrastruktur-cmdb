// VM inventory: virtual machines merged by name from central sources (Active Directory, Azure Arc / Azure,
// patch management, backup). Shared by API and web client.

import type { AssetStatus } from './model';

// ---------------------------------------------------------------------------- sources

export const VM_SOURCE_KINDS = ['ad', 'azure', 'manageengine', 'rubrik', 'checkmk', 'push'] as const;
export type VmSourceKind = (typeof VM_SOURCE_KINDS)[number];

export const VM_SOURCE_KIND_META: Record<VmSourceKind, { label: string; description: string }> = {
  ad: { label: 'Active Directory', description: 'Computer objects of one domain over LDAPS (one source per domain)' },
  azure: { label: 'Azure Arc & Azure VMs', description: 'Arc-enabled servers and Azure virtual machines of all subscriptions, through Azure Resource Graph' },
  manageengine: { label: 'Patch management (ManageEngine / Zoho)', description: 'Computers with agent and patch status from Endpoint Central or Patch Manager Plus (cloud or on-premises)' },
  rubrik: { label: 'Backup (Rubrik Security Cloud)', description: 'Protected virtual machines (vSphere, Hyper-V, Azure, GCP, Nutanix) with SLA domain and last snapshot' },
  checkmk: { label: 'Monitoring (Checkmk)', description: 'Monitored hosts with host state and service problems, through the Checkmk REST API (automation user, read only)' },
  push: { label: 'Push API', description: 'Your own scripts report VMs with an API token (for anything the central tools do not know)' },
};

export interface AdVmConfig {
  /** ldaps://dc01.example.local:636 (recommended) or ldap://dc01.example.local:389 (unencrypted) */
  url: string;
  baseDn: string;
  bindDn: string;
  /** Only computers with a server operating system */
  serversOnly: boolean;
  /** trusted certificates (PEM): an internal CA, or the certificate taken over with "Trust this certificate" */
  caPem?: string;
  /** false: accept any certificate (encrypted, but not verified – not recommended) */
  tlsVerify?: boolean;
}

export interface AzureVmConfig {
  /** managed_identity: the App Service's identity (no secret); client_secret: app registration (e.g. for local tests) */
  auth: 'managed_identity' | 'client_secret';
  tenantId?: string;
  clientId?: string;
  /** user-assigned managed identity (empty = system-assigned) */
  managedIdentityClientId?: string;
  /** empty = every subscription the identity can read */
  subscriptions?: string[];
  includeArc: boolean;
  includeAzureVms: boolean;
}

export interface ManageEngineVmConfig {
  variant: 'cloud' | 'onprem';
  product: 'endpoint_central' | 'patch_manager_plus';
  /** cloud: https://endpointcentral.manageengine.eu (or .com …); on-premises: https://server:8383 */
  baseUrl: string;
  /** cloud only: https://accounts.zoho.eu (or .com …) */
  accountsUrl?: string;
  /** cloud only: client ID of the Zoho "Self Client" */
  clientId?: string;
  /** read the patch status as well (missing patches) */
  patchStatus: boolean;
  caPem?: string;
}

export interface RubrikVmConfig {
  /** https://<organisation>.my.rubrik.com */
  url: string;
  /** client ID of the service account (the secret is stored encrypted) */
  clientId?: string;
  /** only when a firewall / proxy inspects TLS on the way to Rubrik */
  caPem?: string;
  objectTypes: RubrikObjectType[];
}

export const RUBRIK_OBJECT_TYPES = ['vsphere', 'hyperv', 'azure', 'gcp', 'nutanix'] as const;
export type RubrikObjectType = (typeof RUBRIK_OBJECT_TYPES)[number];
export const RUBRIK_OBJECT_TYPE_META: Record<RubrikObjectType, { label: string; platform: VmPlatform }> = {
  vsphere: { label: 'VMware vSphere VMs', platform: 'VMware vSphere' },
  hyperv: { label: 'Hyper-V VMs', platform: 'Hyper-V' },
  azure: { label: 'Azure VMs', platform: 'Azure' },
  gcp: { label: 'GCP instances', platform: 'Google Cloud' },
  nutanix: { label: 'Nutanix AHV VMs', platform: 'Other' },
};

export interface CheckmkVmConfig {
  /** address of the Checkmk site, e.g. https://monitoring.example.com/mysite */
  url: string;
  /** automation user (its secret is stored encrypted as apiToken) */
  username: string;
  /** only when the server uses an internal CA or a firewall inspects TLS */
  caPem?: string;
  /** also read CPU and RAM (average of 7 days) and the disk space of the VMs – one request per VM and value */
  details?: boolean;
}

export interface PushVmConfig {
  /** which chip the reported VMs count for */
  category: VmCategory;
}

export type VmSourceConfig = AdVmConfig | AzureVmConfig | ManageEngineVmConfig | RubrikVmConfig | CheckmkVmConfig | PushVmConfig;

/** The chip a source counts for */
export function vmSourceCategory(kind: VmSourceKind, config: unknown): VmCategory {
  const c = (config ?? {}) as Partial<AzureVmConfig & PushVmConfig>;
  switch (kind) {
    case 'ad':
      return 'ad';
    case 'azure':
      return c.includeArc === false && c.includeAzureVms !== false ? 'azure' : 'arc';
    case 'manageengine':
      return 'patch';
    case 'rubrik':
      return 'backup';
    case 'checkmk':
      return 'monitoring';
    case 'push':
      return c.category && (VM_CATEGORIES as readonly string[]).includes(c.category) ? c.category : 'other';
  }
}

/** An enabled source without a single current finding: never ran, failed every time or found nothing */
export interface VmIdleSource {
  id: string;
  name: string;
  kind: VmSourceKind;
  category: VmCategory;
  last_run_at: string | null;
  /** summary of the last run – administrators only */
  last_status: string | null;
}

/** Stored encrypted; the API only says which values are set */
export interface VmSourceSecrets {
  bindPassword?: string;
  clientSecret?: string;
  /** ManageEngine cloud (Zoho OAuth) */
  refreshToken?: string;
  /** ManageEngine on-premises; Checkmk: secret of the automation user */
  apiToken?: string;
}
export const VM_SECRET_KEYS = ['bindPassword', 'clientSecret', 'refreshToken', 'apiToken'] as const;

export interface VmSource {
  id: string;
  name: string;
  kind: VmSourceKind;
  enabled: boolean;
  auto_create: boolean;
  schedule_hours: number;
  config: VmSourceConfig;
  secrets_set: (keyof VmSourceSecrets)[];
  /** certificates stored in config.caPem */
  ca_info: VmCertInfo[];
  last_run_at: string | null;
  last_status: string | null;
  created_at: string;
  observations: number;
  vms: number;
  review: number;
  last_run: VmRun | null;
}

export interface VmRun {
  id: string;
  source_id: string;
  source_name?: string;
  trigger: 'manual' | 'schedule' | 'push';
  status: 'running' | 'ok' | 'error';
  started_at: string;
  finished_at: string | null;
  found: number;
  created: number;
  linked: number;
  review: number;
  skipped: number;
  /** ignored by an "ignore automatically" rule */
  ignored: number;
  missing: number;
  warnings: string[];
  /** while running: what the run is doing right now */
  progress?: string | null;
  error: string | null;
}

// ---------------------------------------------------------------------------- observations

export const VM_CATEGORIES = ['ad', 'arc', 'azure', 'patch', 'backup', 'monitoring', 'other'] as const;
export type VmCategory = (typeof VM_CATEGORIES)[number];

export const VM_CATEGORY_META: Record<VmCategory, { label: string; tool: string; color: string }> = {
  ad: { label: 'AD', tool: 'Active Directory', color: '#5b5fc7' },
  arc: { label: 'Arc', tool: 'Azure Arc', color: '#0f6cbd' },
  azure: { label: 'Azure', tool: 'Azure VM', color: '#0078d4' },
  patch: { label: 'Patch', tool: 'Patch management', color: '#d46b08' },
  backup: { label: 'Backup', tool: 'Backup', color: '#13a8a8' },
  monitoring: { label: 'Mon', tool: 'Monitoring', color: '#2f9e44' },
  other: { label: 'Other', tool: 'Other source', color: '#8c99a6' },
};

export const VM_PLATFORMS = ['VMware vSphere', 'Hyper-V', 'HPE VM Essentials', 'Azure', 'Google Cloud', 'Other'] as const;
export type VmPlatform = (typeof VM_PLATFORMS)[number];

export type VmHealth = 'ok' | 'warn' | 'bad';

/** What a source reports about one machine (normalised by the connector) */
export interface VmObservationData {
  fqdn?: string | null;
  os?: string | null;
  ip?: string | null;
  platform?: VmPlatform | null;
  /** true: certainly virtual (VM object, virtual hardware); false: certainly physical; null: unknown */
  virtual?: boolean | null;
  vcpu?: number | null;
  ram_gb?: number | null;
  /** Azure resource id, vSphere UUID … – identical across sources when present */
  cloud_id?: string | null;
  power?: 'on' | 'off' | null;
  health?: VmHealth;
  health_note?: string | null;
  /** key facts for the detail card */
  facts?: [string, string][];
  /** link into the tool */
  url?: string | null;
  /** last sign of life reported by the source (ISO) */
  last_activity?: string | null;
  /** backup of a deleted VM */
  relic?: boolean;
  /** not seen for a long time (old AD logon, silent agent, long disconnected) – only such findings make a VM "gone?" */
  stale?: boolean;
  /** values read per VM in an extra step (Checkmk: CPU / RAM / disk) and when – kept until they are read again */
  details?: { at: string; facts: [string, string][] } | null;
}

/** One finding of a connector */
export interface VmFinding extends VmObservationData {
  key: string;
  name: string;
  category: VmCategory;
  /** original record (admin view "raw data") */
  raw?: unknown;
}

export const VM_OBSERVATION_STATES = ['linked', 'review', 'ignored', 'skipped'] as const;
export type VmObservationState = (typeof VM_OBSERVATION_STATES)[number];

export const VM_REVIEW_REASONS = {
  ambiguous: 'Several VMs have this name',
  domain_mismatch: 'Same name, but another domain',
  physical_match: 'The name belongs to a device that is not a VM',
  unknown_plant: 'Unknown location code – no plant with this code',
  name_differs: 'The name has an addition (e.g. “(old)”)',
  new_vm: 'New VM – automatic creation is off for this source',
  unlinked: 'Unlinked by hand',
} as const;
export type VmReviewReason = keyof typeof VM_REVIEW_REASONS;

export interface VmObservation {
  id: string;
  source_id: string;
  source_name: string;
  source_kind: VmSourceKind;
  key: string;
  name: string;
  name_key: string;
  category: VmCategory;
  plant_id: string | null;
  plant_code: string | null;
  data: VmObservationData;
  state: VmObservationState;
  asset_id: string | null;
  asset_name: string | null;
  matched_by: string | null;
  review_reason: VmReviewReason | null;
  review_asset_id: string | null;
  review_asset_name: string | null;
  review_asset_type: string | null;
  /** label of the rule that ignored it automatically (null: ignored by hand or not ignored) */
  ignore_rule: string | null;
  first_seen: string;
  last_seen: string;
  missing_since: string | null;
}

// ---------------------------------------------------------------------------- list

export const VM_CHIP_SLOTS = ['ad', 'cloud', 'patch', 'backup', 'monitoring'] as const;
export type VmChipSlot = (typeof VM_CHIP_SLOTS)[number];
/** ok: found · warn: found but outdated/offline · missing: expected but not found · na: not expected */
export type VmChipState = 'ok' | 'warn' | 'missing' | 'na';

export interface VmChip {
  category: VmCategory;
  state: VmChipState;
  note: string | null;
}

export const VM_GAPS = {
  arc_missing: { label: 'Not in Azure Arc', severity: 'warn' },
  arc_warn: { label: 'Arc offline', severity: 'warn' },
  azure_missing: { label: 'Azure VM not found', severity: 'warn' },
  ad_missing: { label: 'Not in AD', severity: 'warn' },
  ad_warn: { label: 'AD logon outdated', severity: 'warn' },
  patch_missing: { label: 'No patch agent', severity: 'warn' },
  patch_warn: { label: 'Patch warning', severity: 'warn' },
  backup_missing: { label: 'Not in backup', severity: 'bad' },
  backup_warn: { label: 'Backup outdated', severity: 'warn' },
  monitoring_missing: { label: 'Not monitored', severity: 'warn' },
  monitoring_warn: { label: 'Monitoring: host down', severity: 'warn' },
  gone: { label: 'Gone? Stale only', severity: 'idle' },
} as const;
export type VmGap = keyof typeof VM_GAPS;

export interface VmListItem {
  id: string;
  name: string;
  fqdn: string | null;
  os: string | null;
  status: AssetStatus;
  plant_id: string | null;
  plant_code: string | null;
  platform: string | null;
  last_seen_at: string | null;
  power: 'on' | 'off' | null;
  chips: Record<VmChipSlot, VmChip>;
  gaps: VmGap[];
  sources: number;
}

export interface VmListResponse {
  items: VmListItem[];
  total: number;
  counts: Partial<Record<VmGap, number>> & { all: number; review: number };
  /** categories with at least one enabled source – chips of others are "not expected" */
  active_categories: VmCategory[];
}

// ---------------------------------------------------------------------------- settings & rules

export interface VmPlatformRule {
  /** case-insensitive text in manufacturer / model / cloud provider */
  match: string;
  platform: VmPlatform;
  virtual: boolean;
}

/** What an "ignore automatically" rule looks at */
export const VM_IGNORE_FIELDS = {
  name: { label: 'Name', placeholder: '^[0-9A-F]{32}$', hint: 'regular expression on the name (upper case, without domain)' },
  resource_group: { label: 'Azure resource group', placeholder: '^databricks-rg-', hint: 'regular expression on the resource group (Azure Arc and Azure VMs)' },
  tag: { label: 'Azure tag', placeholder: 'Vendor=Databricks', hint: 'Key or Key=Value, letter case does not matter' },
} as const;
export type VmIgnoreField = keyof typeof VM_IGNORE_FIELDS;

/** Findings that match are ignored automatically: never created, never in "to review" (e.g. Databricks cluster nodes) */
export interface VmIgnoreRule {
  field: VmIgnoreField;
  match: string;
  /** shown with the ignored findings */
  label: string;
}

export interface VmSettings {
  /** regular expression for VM names (after normalisation, upper case) */
  vmPattern: string;
  /** the first N characters of the name are the plant code (0 = off) */
  prefixLength: number;
  /** AD logon / patch agent contact older than this → outdated */
  staleDays: number;
  /** newest backup older than this → outdated */
  backupMaxAgeHours: number;
  platformRules: VmPlatformRule[];
  ignoreRules: VmIgnoreRule[];
}

export const DEFAULT_VM_SETTINGS: VmSettings = {
  vmPattern: '^[A-Z0-9]{3}VM',
  prefixLength: 3,
  staleDays: 45,
  backupMaxAgeHours: 48,
  platformRules: [
    { match: 'VMware', platform: 'VMware vSphere', virtual: true },
    { match: 'Virtual Machine', platform: 'Hyper-V', virtual: true },
    { match: 'Hyper-V', platform: 'Hyper-V', virtual: true },
    { match: 'QEMU', platform: 'HPE VM Essentials', virtual: true },
    { match: 'KVM', platform: 'HPE VM Essentials', virtual: true },
    { match: 'Google', platform: 'Google Cloud', virtual: true },
    { match: 'GCP', platform: 'Google Cloud', virtual: true },
    { match: 'Nutanix', platform: 'Other', virtual: true },
    { match: 'Amazon EC2', platform: 'Other', virtual: true },
    { match: 'HPE', platform: 'Other', virtual: false },
    { match: 'Hewlett', platform: 'Other', virtual: false },
    { match: 'Dell', platform: 'Other', virtual: false },
    { match: 'Lenovo', platform: 'Other', virtual: false },
    { match: 'Fujitsu', platform: 'Other', virtual: false },
    { match: 'Cisco', platform: 'Other', virtual: false },
    { match: 'Supermicro', platform: 'Other', virtual: false },
  ],
  ignoreRules: [
    { field: 'tag', match: 'Vendor=Databricks', label: 'Azure Databricks cluster node' },
    { field: 'resource_group', match: '^databricks-rg-', label: 'Azure Databricks managed resource group' },
    { field: 'resource_group', match: '^MC_', label: 'AKS node (Kubernetes)' },
    { field: 'name', match: '^[0-9A-F]{32}$', label: 'Generated name (32 hex characters)' },
  ],
};

/** What an ignore rule is tested against: the name and – for Azure – resource group and tags of the original record */
export interface VmIgnoreSubject {
  nameKey: string;
  resourceGroup?: string | null;
  tags?: Record<string, unknown> | null;
}

const ruleRegexCache = new Map<string, RegExp | null>();
function ruleRegex(pattern: string): RegExp | null {
  if (!ruleRegexCache.has(pattern)) {
    let re: RegExp | null = null;
    try {
      re = new RegExp(pattern, 'i');
    } catch {
      re = null;
    }
    if (ruleRegexCache.size > 500) ruleRegexCache.clear();
    ruleRegexCache.set(pattern, re);
  }
  return ruleRegexCache.get(pattern) ?? null;
}

/** The first "ignore automatically" rule that matches, or null */
export function matchIgnoreRule(subject: VmIgnoreSubject, rules: VmIgnoreRule[] | null | undefined): VmIgnoreRule | null {
  for (const r of rules ?? []) {
    const m = (r.match ?? '').trim();
    if (!m) continue;
    if (r.field === 'tag') {
      const tags = subject.tags;
      if (!tags || typeof tags !== 'object' || Array.isArray(tags)) continue;
      const i = m.indexOf('=');
      const key = (i < 0 ? m : m.slice(0, i)).trim().toLowerCase();
      const value = i < 0 ? null : m.slice(i + 1).trim().toLowerCase();
      const hit = Object.entries(tags).some(([k, v]) => k.toLowerCase() === key && (value === null || String(v ?? '').trim().toLowerCase() === value));
      if (hit) return r;
      continue;
    }
    const text = r.field === 'name' ? subject.nameKey : (subject.resourceGroup ?? '');
    if (!text) continue;
    const re = ruleRegex(m);
    if (re && re.test(text.slice(0, 300))) return r;
  }
  return null;
}

/**
 * "mucvmsql02.corp.example.com" → MUCVMSQL02; "MUCVMERP01 (old)" or "MUCVMERP01_restore" → MUCVMERP01 with altered = true.
 * altered: more than the domain and the letter case was removed – such names are never merged automatically.
 */
export function normalizeVmName(raw: string | null | undefined): { key: string; altered: boolean } {
  const s = (raw ?? '').trim();
  if (!s) return { key: '', altered: false };
  const first = s.split(/[\s(\[{]/)[0];
  const altered = first.length !== s.length;
  // FQDN → host name (but keep IP addresses whole)
  const host = /^\d{1,3}(\.\d{1,3}){3}$/.test(first) ? first : first.split('.')[0];
  // host names have no underscore: "MUCVMERP01_restore" is a copy or a display name
  const [base, ...rest] = host.split('_');
  // host names have at most 63 characters – also keeps the admin-defined name pattern cheap
  return { key: base.toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 64), altered: altered || rest.length > 0 };
}

/** Domain part of a FQDN in lower case (null without domain) */
export function domainOf(fqdn: string | null | undefined): string | null {
  const s = (fqdn ?? '').trim().toLowerCase();
  const i = s.indexOf('.');
  return i > 0 && !/^\d{1,3}(\.\d{1,3}){3}$/.test(s) ? s.slice(i + 1) : null;
}

export function vmPatternRegex(settings: Pick<VmSettings, 'vmPattern'>): RegExp | null {
  try {
    return settings.vmPattern ? new RegExp(settings.vmPattern, 'i') : null;
  } catch {
    return null;
  }
}

/** A VM name (pattern) or a source that knows it is virtual */
export function looksLikeVm(nameKey: string, virtual: boolean | null | undefined, settings: Pick<VmSettings, 'vmPattern'>): boolean {
  if (virtual === true) return true;
  if (virtual === false) return false;
  const re = vmPatternRegex(settings);
  return !!re && re.test(nameKey);
}

/** Platform from manufacturer / model / cloud provider text, by the first matching rule */
export function platformFromHardware(texts: (string | null | undefined)[], rules: VmPlatformRule[]): { platform: VmPlatform; virtual: boolean } | null {
  const hay = texts.filter(Boolean).join(' ').toLowerCase();
  if (!hay) return null;
  for (const r of rules) {
    if (r.match && hay.includes(r.match.toLowerCase())) return { platform: r.platform, virtual: r.virtual };
  }
  return null;
}

// ---------------------------------------------------------------------------- "Check connection"

export const VM_CHECK_STEPS = {
  dns: 'Name resolution (DNS)',
  tcp: 'Network connection (TCP)',
  tls: 'Certificate (TLS)',
  auth: 'Sign-in',
  query: 'Test query',
  fields: 'Data fields',
} as const;
export type VmCheckStepKey = keyof typeof VM_CHECK_STEPS;

export interface VmCheckStep {
  key: VmCheckStepKey;
  status: 'ok' | 'warn' | 'failed' | 'skipped';
  detail: string;
  hint: string | null;
}

/** A certificate as shown to people (and offered for "Trust this certificate") */
export interface VmCertInfo {
  subject: string | null;
  issuer: string | null;
  validTo: string | null;
  /** SHA-256, hex with colons */
  fingerprint: string;
  isCa: boolean;
}

export interface VmCheckResult {
  ok: boolean;
  target: string | null;
  steps: VmCheckStep[];
  /** first names of the test query */
  sample: string[];
  count: number;
  /** the server's certificate is not trusted: this one (top of the chain the server sent) can be trusted with one click */
  trustOffer?: (VmCertInfo & { pem: string }) | null;
}
