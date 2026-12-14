// Applications / IT services and the impact analysis ("If this device fails"). Shared by API and web client.

import type { AssetStatus, AssetType, Criticality, RelationType } from './model';

export const APP_STATUSES = ['planned', 'production', 'test', 'retired'] as const;
export type AppStatus = (typeof APP_STATUSES)[number];
export const APP_STATUS_META: Record<AppStatus, { label: string; color: string }> = {
  planned: { label: 'Planned', color: 'default' },
  production: { label: 'Production', color: 'success' },
  test: { label: 'Test', color: 'blue' },
  retired: { label: 'Retired', color: 'default' },
};

/**
 * Relations along which a failure spreads: the source depends on the target
 * (an access point on its uplink switch, a VM on its host, a server on its UPS …).
 */
/** a failing target takes its sources down – "member_of" not: one failing host does not take the cluster down */
export const IMPACT_RELATIONS: RelationType[] = ['uplink', 'runs_on', 'powered_by', 'depends_on', 'uses_storage'];

/** A license that ends within this many days is shown as "expires soon" */
export const LICENSE_WARN_DAYS = 90;

export const LICENSE_STATES = ['none', 'perpetual', 'valid', 'expiring', 'expired'] as const;
export type LicenseState = (typeof LICENSE_STATES)[number];
export const LICENSE_STATE_META: Record<LicenseState, { label: string; color: string }> = {
  none: { label: 'No license', color: 'default' },
  perpetual: { label: 'Perpetual license', color: 'success' },
  valid: { label: 'License valid', color: 'success' },
  expiring: { label: 'License expires soon', color: 'orange' },
  expired: { label: 'License expired', color: 'red' },
};

/**
 * License state of an application. `today` is a "YYYY-MM-DD" date; the license is still valid on its last day.
 */
export function licenseState(app: Pick<Application, 'licensed' | 'license_valid_until'>, today: string): LicenseState {
  if (!app.licensed) return 'none';
  if (!app.license_valid_until) return 'perpetual';
  const days = Math.round((Date.parse(app.license_valid_until) - Date.parse(today)) / 86_400_000);
  if (days < 0) return 'expired';
  return days <= LICENSE_WARN_DAYS ? 'expiring' : 'valid';
}

/** "Needs attention" for the license of an application: ends within LICENSE_WARN_DAYS or has ended. Retired applications are ignored. */
export function licenseAttention(app: Pick<Application, 'status' | 'licensed' | 'license_valid_until'>, today: string): 'expiring' | 'expired' | null {
  if (app.status === 'retired') return null;
  const state = licenseState(app, today);
  return state === 'expiring' || state === 'expired' ? state : null;
}

export interface Application {
  id: string;
  name: string;
  status: AppStatus;
  criticality: Criticality;
  plant_id: string | null;
  plant_code?: string | null;
  plant_name?: string | null;
  owner: string | null;
  url: string | null;
  description: string | null;
  /** the application needs a license */
  licensed: boolean;
  /** last day the license is valid ("YYYY-MM-DD"); empty for a perpetual license and for applications without a license */
  license_valid_until: string | null;
  asset_count?: number;
  created_at: string;
  updated_at: string;
}

export interface ApplicationAsset {
  asset_id: string;
  name: string;
  type: AssetType;
  status: AssetStatus;
  criticality: Criticality;
  plant_code: string | null;
  ip_address: string | null;
  role: string | null;
}

export interface ImpactAsset {
  id: string;
  name: string;
  type: AssetType;
  status: AssetStatus;
  criticality: Criticality;
  plant_code: string | null;
  /** 1 = depends directly on the device */
  depth: number;
  /** relation over which it is affected and the device it hangs on */
  relation: RelationType;
  via_id: string;
  via_name: string;
}

export interface ImpactApplication {
  id: string;
  name: string;
  status: AppStatus;
  criticality: Criticality;
  /** devices of the application that fail */
  assets: string[];
}

export interface ImpactResult {
  /** Devices that stop working (directly or indirectly) when this one fails */
  affected: ImpactAsset[];
  applications: ImpactApplication[];
  /** Redundancy partners of the device – the real impact may be lower */
  redundant: { id: string; name: string }[];
}

export interface ApplicationDetail extends Application {
  assets: ApplicationAsset[];
  /** Infrastructure the application needs (devices its devices depend on, transitively) */
  dependencies: (ImpactAsset & { for_name: string })[];
}
