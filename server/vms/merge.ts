import type { Request } from 'express';
import type { AssetInput } from '../lib/schemas';
import { assetSchema } from '../lib/schemas';
import { parse } from '../lib/http';
import { audit, snapshot } from '../lib/audit';
import type { DbClient } from '../db/pool';
import { insertAsset, resolveAssetLocation } from '../services/assets';
import { cleanAttributes, loadAssetTypeSettings } from '../services/assetTypes';
import type { AssetTypeSettings } from '../../shared/model';
import {
  domainOf,
  looksLikeVm,
  matchIgnoreRule,
  normalizeVmName,
  type VmCategory,
  type VmFinding,
  type VmObservationData,
  type VmObservationState,
  type VmReviewReason,
  type VmSettings,
} from '../../shared/vms';

/**
 * Merges what the sources report onto assets of type "vm":
 * sticky link → same cloud id → unique name among VMs → (not a VM) unique name of another device →
 * create a new VM (name pattern or virtual hardware, plant from the name prefix) → otherwise "to review".
 * Before all that: a finding that matches an "ignore automatically" rule (e.g. Databricks cluster nodes) is ignored.
 */

export interface MergeStats {
  found: number;
  created: number;
  linked: number;
  review: number;
  skipped: number;
  ignored: number;
  missing: number;
}

export const emptyStats = (): MergeStats => ({ found: 0, created: 0, linked: 0, review: 0, skipped: 0, ignored: 0, missing: 0 });

interface AssetRef {
  id: string;
  name: string;
  type: string;
  fqdn: string | null;
  plant_id: string | null;
}

interface ObsRow {
  id: string;
  source_id: string;
  name: string;
  name_key: string;
  category: VmCategory;
  plant_id: string | null;
  data: VmObservationData;
  state: VmObservationState;
  asset_id: string | null;
  review_reason: VmReviewReason | null;
  ignore_rule: string | null;
  /** from the original record (Azure): only for the ignore rules, never shown */
  resource_group: string | null;
  tags: Record<string, unknown> | null;
}

/** Columns of an ObsRow (alias o for vm_observation) */
const OBS_ROW = `o.id, o.source_id, o.name, o.name_key, o.category, o.plant_id, o.data, o.state, o.asset_id, o.review_reason, o.ignore_rule,
  CASE WHEN jsonb_typeof(o.raw) = 'object' AND jsonb_typeof(o.raw->'resourceGroup') = 'string' THEN o.raw->>'resourceGroup' END AS resource_group,
  CASE WHEN jsonb_typeof(o.raw) = 'object' AND jsonb_typeof(o.raw->'tags') = 'object' THEN o.raw->'tags' END AS tags`;

interface Outcome {
  state: VmObservationState;
  asset_id: string | null;
  matched_by: string | null;
  review_reason: VmReviewReason | null;
  review_asset_id: string | null;
  ignore_rule: string | null;
  created?: boolean;
}

const IPV4 = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
/** A parseable date that is not in the future (sources sometimes send garbage) */
const validSeen = (v: string | null | undefined): string | null => {
  if (!v) return null;
  const t = Date.parse(v);
  return Number.isNaN(t) || t > Date.now() + 60_000 || t < Date.UTC(2000, 0, 1) ? null : new Date(t).toISOString();
};
const validIp = (ip: string | null | undefined) => (ip && (IPV4.test(ip) || (ip.includes(':') && /^[0-9a-f:]+$/i.test(ip))) ? ip : null);

/** Everything a merge needs, loaded once per run */
export class MergeContext {
  private byName = new Map<string, AssetRef[]>();
  private byCloudId = new Map<string, Set<string>>();
  private plants = new Map<string, string>();
  private typeSettings: AssetTypeSettings | null = null;
  stats = emptyStats();
  createdKeys = new Set<string>();
  warnings: string[] = [];

  constructor(
    public db: DbClient,
    public settings: VmSettings,
    public sourceName: string,
  ) {}

  async load() {
    const { rows: plants } = await this.db.query<{ id: string; code: string }>('SELECT id, code FROM plant');
    for (const p of plants) this.plants.set(p.code.trim().toUpperCase(), p.id);
    const { rows: assets } = await this.db.query<AssetRef>(`SELECT id, name, type, fqdn, plant_id FROM asset WHERE status <> 'retired'`);
    for (const a of assets) this.addAsset(a);
    const { rows: ids } = await this.db.query<{ cid: string; asset_id: string }>(
      `SELECT lower(data->>'cloud_id') AS cid, asset_id FROM vm_observation WHERE state = 'linked' AND asset_id IS NOT NULL AND coalesce(data->>'cloud_id', '') <> ''`,
    );
    for (const r of ids) this.addCloudId(r.cid, r.asset_id);
    this.typeSettings = await loadAssetTypeSettings(this.db);
  }

  private undo: (() => void)[] | null = null;

  /** Remembers what the next record changes in memory, to forget it again when its savepoint is rolled back */
  begin() {
    this.undo = [];
  }

  rollback() {
    for (const u of (this.undo ?? []).reverse()) u();
    this.undo = null;
  }

  commit() {
    this.undo = null;
  }

  addAsset(a: AssetRef) {
    const keys = new Set([normalizeVmName(a.name).key, normalizeVmName(a.fqdn).key].filter(Boolean));
    for (const k of keys) {
      const list = this.byName.get(k) ?? [];
      if (!list.some((x) => x.id === a.id)) {
        list.push(a);
        this.undo?.push(() => this.byName.set(k, (this.byName.get(k) ?? []).filter((x) => x.id !== a.id)));
      }
      this.byName.set(k, list);
    }
  }

  addCloudId(cid: string | null | undefined, assetId: string) {
    if (!cid) return;
    const k = cid.toLowerCase();
    const set = this.byCloudId.get(k) ?? new Set<string>();
    if (!set.has(assetId)) this.undo?.push(() => this.byCloudId.get(k)?.delete(assetId));
    set.add(assetId);
    this.byCloudId.set(k, set);
  }

  addCreated(nameKey: string) {
    if (!this.createdKeys.has(nameKey)) this.undo?.push(() => this.createdKeys.delete(nameKey));
    this.createdKeys.add(nameKey);
  }

  plantFor(nameKey: string): string | null {
    const n = this.settings.prefixLength;
    if (!n || nameKey.length <= n) return null;
    return this.plants.get(nameKey.slice(0, n)) ?? null;
  }

  candidates(nameKey: string): AssetRef[] {
    return this.byName.get(nameKey) ?? [];
  }

  cloudMatch(cid: string | null | undefined): string | null {
    if (!cid) return null;
    const set = this.byCloudId.get(cid.toLowerCase());
    return set && set.size === 1 ? [...set][0] : null;
  }

  get assetTypeSettings() {
    return this.typeSettings!;
  }
}

/** Decides what to do with one observation. allowCreate = false when re-checking observations of other sources. */
async function evaluate(ctx: MergeContext, obs: ObsRow, allowCreate: boolean): Promise<Outcome> {
  const keep = (o: Partial<Outcome> & { state: VmObservationState }): Outcome => ({ asset_id: null, matched_by: null, review_reason: null, review_asset_id: null, ignore_rule: null, ...o });
  const review = (reason: VmReviewReason, suggestion: string | null = null) => keep({ state: 'review', review_reason: reason, review_asset_id: suggestion });

  // 0. generated machines nobody wants in the CMDB (Databricks cluster nodes, Kubernetes nodes …)
  const rule = matchIgnoreRule({ nameKey: obs.name_key, resourceGroup: obs.resource_group, tags: obs.tags }, ctx.settings.ignoreRules);
  if (rule) return keep({ state: 'ignored', ignore_rule: (rule.label || `${rule.field}: ${rule.match}`).slice(0, 200) });

  const { altered } = normalizeVmName(obs.name);
  const isVm = looksLikeVm(obs.name_key, obs.data.virtual, ctx.settings);

  // 1. same cloud id as an observation that is already linked
  const byCloud = ctx.cloudMatch(obs.data.cloud_id);
  if (byCloud) return keep({ state: 'linked', asset_id: byCloud, matched_by: 'cloud_id' });

  // 2. by name
  const all = ctx.candidates(obs.name_key);
  const vms = all.filter((a) => a.type === 'vm');
  if (vms.length === 1) {
    const a = vms[0];
    if (altered) return review('name_differs', a.id);
    const d1 = domainOf(obs.data.fqdn);
    const d2 = domainOf(a.fqdn);
    if (d1 && d2 && d1 !== d2) return review('domain_mismatch', a.id);
    return keep({ state: 'linked', asset_id: a.id, matched_by: 'name' });
  }
  if (vms.length > 1) return review('ambiguous', vms[0].id);
  const others = all.filter((a) => a.type !== 'vm');
  if (others.length === 1) {
    if (!isVm && !altered) return keep({ state: 'linked', asset_id: others[0].id, matched_by: 'name' });
    return review('physical_match', others[0].id);
  }
  if (others.length > 1) return isVm ? review('ambiguous', others[0].id) : keep({ state: 'skipped' });

  // 3. nothing with this name yet
  if (!isVm || obs.data.relic) return keep({ state: 'skipped' });
  if (altered) return review('name_differs');
  const plantId = ctx.plantFor(obs.name_key);
  if (!plantId) return review('unknown_plant');
  if (!allowCreate) return review('new_vm');
  const created = await createVm(ctx, obs, plantId);
  return keep({ state: 'linked', asset_id: created, matched_by: 'created', created: true });
}

/** Creates the VM asset for an observation (system user, audited with the source) */
export async function createVm(ctx: MergeContext, obs: Pick<ObsRow, 'name_key' | 'data'>, plantId: string | null, req: Request | null = null): Promise<string> {
  const d = obs.data;
  const input: AssetInput = parse(assetSchema, {
    type: 'vm',
    name: obs.name_key,
    status: 'active',
    plant_id: plantId,
    fqdn: d.fqdn ? String(d.fqdn).slice(0, 255) : null,
    os: d.os ? String(d.os).slice(0, 200) : null,
    ip_address: validIp(d.ip),
    attributes: { platform: d.platform ?? undefined, vcpu: d.vcpu ?? undefined, ram_gb: d.ram_gb ?? undefined },
  });
  input.attributes = cleanAttributes('vm', input.attributes, ctx.assetTypeSettings);
  const loc = await resolveAssetLocation(ctx.db, input);
  const created = await insertAsset(ctx.db, input, loc, req?.user?.id ?? null);
  const seen = validSeen(d.last_activity);
  if (seen) await ctx.db.query('UPDATE asset SET last_seen_at = $2 WHERE id = $1', [created.id, seen]);
  await audit(ctx.db, req, {
    action: 'create',
    entityType: 'asset',
    entityId: created.id,
    entityLabel: created.name,
    plantId: created.plant_id,
    changes: { ...snapshot(created), _source: `VM inventory: ${ctx.sourceName}` },
  });
  ctx.addAsset({ id: created.id, name: created.name, type: 'vm', fqdn: created.fqdn, plant_id: created.plant_id });
  ctx.addCreated(obs.name_key);
  return created.id;
}

/** Fills only empty fields of the device and moves "last seen" forward. Returns true when a field was filled. */
export async function fillEmpty(db: DbClient, assetId: string, d: VmObservationData, sourceName: string): Promise<boolean> {
  const { rows } = await db.query('SELECT * FROM asset WHERE id = $1 FOR UPDATE', [assetId]);
  const a = rows[0];
  if (!a) return false;
  const changes: Record<string, { from: unknown; to: unknown }> = {};
  const fill = (col: string, value: string | null | undefined) => {
    if (value && (a[col] === null || a[col] === '')) changes[col] = { from: null, to: value.slice(0, 200) };
  };
  fill('fqdn', d.fqdn);
  fill('os', d.os);
  fill('ip_address', validIp(d.ip));
  const attrs = { ...(a.attributes ?? {}) } as Record<string, unknown>;
  if (a.type === 'vm') {
    const attr = (k: string, v: unknown) => {
      if (v !== null && v !== undefined && v !== '' && (attrs[k] === undefined || attrs[k] === null || attrs[k] === '')) {
        attrs[k] = v;
        changes[`attributes.${k}`] = { from: null, to: v };
      }
    };
    attr('platform', d.platform);
    attr('vcpu', typeof d.vcpu === 'number' && d.vcpu > 0 ? d.vcpu : null);
    attr('ram_gb', typeof d.ram_gb === 'number' && d.ram_gb > 0 ? d.ram_gb : null);
  }
  const cols = Object.keys(changes).filter((k) => !k.startsWith('attributes.'));
  const values = cols.map((k) => changes[k].to);
  const seen = validSeen(d.last_activity);
  if (!cols.length && !Object.keys(changes).length && !seen) return false;
  await db.query(
    `UPDATE asset SET ${cols.map((k, i) => `${k} = $${i + 4}, `).join('')}attributes = $2::jsonb,
            last_seen_at = CASE WHEN $3::timestamptz IS NULL THEN last_seen_at ELSE GREATEST(coalesce(last_seen_at, $3::timestamptz), $3::timestamptz) END
            ${Object.keys(changes).length ? ', updated_at = now()' : ''}
     WHERE id = $1`,
    [assetId, JSON.stringify(attrs), seen, ...values],
  );
  if (Object.keys(changes).length)
    await audit(db, null, { action: 'update', entityType: 'asset', entityId: assetId, entityLabel: a.name, plantId: a.plant_id, changes: { ...changes, _source: `VM inventory: ${sourceName}` } });
  return Object.keys(changes).length > 0;
}

async function applyOutcome(ctx: MergeContext, obs: ObsRow, o: Outcome) {
  await ctx.db.query(
    `UPDATE vm_observation SET state = $2, asset_id = $3, matched_by = $4, review_reason = $5, review_asset_id = $6, ignore_rule = $7 WHERE id = $1`,
    [obs.id, o.state, o.asset_id, o.matched_by, o.review_reason, o.review_asset_id, o.ignore_rule],
  );
  if (o.state === 'linked' && o.asset_id) {
    ctx.addCloudId(obs.data.cloud_id, o.asset_id);
    await fillEmpty(ctx.db, o.asset_id, obs.data, ctx.sourceName);
  }
}

async function mergeOne(ctx: MergeContext, sourceId: string, autoCreate: boolean, f: VmFinding, nameKey: string, key: string) {
  const { db, stats } = ctx;
  const { key: _k, name, category, raw, ...data } = f;
  const { rows } = await db.query<ObsRow>(
    `INSERT INTO vm_observation AS o (source_id, key, name, name_key, category, plant_id, data, raw)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (source_id, key) DO UPDATE SET name = EXCLUDED.name, name_key = EXCLUDED.name_key, category = EXCLUDED.category,
       plant_id = EXCLUDED.plant_id, data = EXCLUDED.data, raw = EXCLUDED.raw, last_seen = now(), missing_since = NULL
     RETURNING ${OBS_ROW}`,
    [sourceId, key, String(name).slice(0, 300), nameKey, category, ctx.plantFor(nameKey), JSON.stringify(data), raw === undefined ? null : JSON.stringify(raw)],
  );
  const obs = rows[0];
  // ignored by hand stays ignored; ignored by a rule is checked again (the rules may have changed)
  if (obs.state === 'ignored' && !obs.ignore_rule) return;
  // manual decisions stay: a link (also after the device moved) and "unlinked by hand"
  if (obs.state === 'linked' && obs.asset_id) {
    await fillEmpty(db, obs.asset_id, obs.data, ctx.sourceName);
    ctx.addCloudId(obs.data.cloud_id, obs.asset_id);
    stats.linked++;
    return;
  }
  if (obs.state === 'review' && obs.review_reason === 'unlinked') {
    stats.review++;
    return;
  }
  const outcome = await evaluate(ctx, obs, autoCreate);
  await applyOutcome(ctx, obs, outcome);
  if (outcome.created) stats.created++;
  else if (outcome.state === 'linked') stats.linked++;
  else if (outcome.state === 'review') stats.review++;
  else if (outcome.state === 'ignored') stats.ignored++;
  else stats.skipped++;
}

/**
 * Stores the findings of one source run and merges them. Runs inside the caller's transaction.
 * complete = true: the findings are everything the source knows – what it no longer reports gets "missing since".
 */
export async function mergeFindings(ctx: MergeContext, sourceId: string, autoCreate: boolean, findings: VmFinding[], complete: boolean): Promise<MergeStats> {
  const { db, stats } = ctx;
  const { rows: startRows } = await db.query<{ t: string }>('SELECT now() AS t');
  const runStart = startRows[0].t;
  const seenKeys = new Set<string>();
  for (const f of findings) {
    const { key: nameKey } = normalizeVmName(f.name);
    const key = String(f.key ?? '').slice(0, 300);
    if (!nameKey || !key || seenKeys.has(key)) continue;
    seenKeys.add(key);
    stats.found++;
    // one broken record must not stop the whole run
    await db.query('SAVEPOINT vm_item');
    ctx.begin();
    try {
      await mergeOne(ctx, sourceId, autoCreate, f, nameKey, key);
      await db.query('RELEASE SAVEPOINT vm_item');
      ctx.commit();
    } catch (err) {
      await db.query('ROLLBACK TO SAVEPOINT vm_item');
      ctx.rollback();
      stats.found--;
      if (ctx.warnings.length < 20) ctx.warnings.push(`${String(f.name).slice(0, 80)}: skipped – ${(err as Error).message.slice(0, 200)}`);
      else if (ctx.warnings.length === 20) ctx.warnings.push('… more records were skipped');
    }
  }

  // a VM created now resolves open findings of other sources with the same name
  if (ctx.createdKeys.size) {
    const { rows: open } = await db.query<ObsRow>(
      `SELECT ${OBS_ROW} FROM vm_observation o
       WHERE o.name_key = ANY($1) AND (o.state = 'skipped' OR (o.state = 'review' AND o.review_reason IN ('new_vm', 'unknown_plant')))`,
      [[...ctx.createdKeys]],
    );
    for (const obs of open) {
      const o = await evaluate(ctx, obs, false);
      if (o.state === 'linked') await applyOutcome(ctx, obs, o);
    }
  }

  if (complete) await db.query(`UPDATE vm_observation SET missing_since = now() WHERE source_id = $1 AND last_seen < $2 AND missing_since IS NULL`, [sourceId, runStart]);
  const { rows: m } = await db.query<{ n: string }>(`SELECT count(*) AS n FROM vm_observation WHERE source_id = $1 AND missing_since IS NOT NULL`, [sourceId]);
  stats.missing = Number(m[0].n);
  return stats;
}

export type { ObsRow };

/** Re-checks one observation now (e.g. after "reset"), without creating a VM. */
export async function reevaluateObservation(db: DbClient, settings: VmSettings, obsId: string): Promise<VmObservationState> {
  const { rows } = await db.query<ObsRow & { source_name: string }>(
    `SELECT ${OBS_ROW}, s.name AS source_name FROM vm_observation o JOIN vm_source s ON s.id = o.source_id WHERE o.id = $1`,
    [obsId],
  );
  const obs = rows[0];
  if (!obs) return 'review';
  const ctx = new MergeContext(db, settings, obs.source_name);
  await ctx.load();
  const o = await evaluate(ctx, obs, false);
  await applyOutcome(ctx, obs, o);
  return o.state;
}

/**
 * Applies the "ignore automatically" rules to everything already stored: findings that now match are ignored
 * (open reviews and "not VMs"), findings a rule ignored before and no rule matches any more are matched again
 * (without creating VMs – the next run of the source may create them). Links and decisions by hand stay.
 */
export async function applyIgnoreRules(db: DbClient, settings: VmSettings): Promise<{ ignored: number; released: number }> {
  const { rows } = await db.query<ObsRow & { source_name: string }>(
    `SELECT ${OBS_ROW}, s.name AS source_name FROM vm_observation o JOIN vm_source s ON s.id = o.source_id
     WHERE (o.state = 'review' AND o.review_reason IS DISTINCT FROM 'unlinked') OR o.state = 'skipped' OR (o.state = 'ignored' AND o.ignore_rule IS NOT NULL)`,
  );
  const ignore = new Map<string, string[]>();
  const release: (ObsRow & { source_name: string })[] = [];
  for (const o of rows) {
    const rule = matchIgnoreRule({ nameKey: o.name_key, resourceGroup: o.resource_group, tags: o.tags }, settings.ignoreRules);
    const label = rule ? (rule.label || `${rule.field}: ${rule.match}`).slice(0, 200) : null;
    if (label && (o.state !== 'ignored' || o.ignore_rule !== label)) ignore.set(label, [...(ignore.get(label) ?? []), o.id]);
    else if (!label && o.state === 'ignored') release.push(o);
  }
  let ignored = 0;
  for (const [label, ids] of ignore) {
    await db.query(
      `UPDATE vm_observation SET state = 'ignored', ignore_rule = $2, asset_id = NULL, matched_by = NULL, review_reason = NULL, review_asset_id = NULL WHERE id = ANY($1)`,
      [ids, label],
    );
    ignored += ids.length;
  }
  if (release.length) {
    const ctx = new MergeContext(db, settings, '');
    await ctx.load();
    for (const o of release) {
      ctx.sourceName = o.source_name;
      await applyOutcome(ctx, o, await evaluate(ctx, { ...o, state: 'review', ignore_rule: null }, false));
    }
  }
  return { ignored, released: release.length };
}
