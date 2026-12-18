import express, { Router, type Request } from 'express';
import type { Pool } from 'pg';
import { z } from 'zod';
import { can, type CurrentUser } from '../../shared/model';
import {
  RUBRIK_OBJECT_TYPES,
  VM_CATEGORIES,
  VM_CHIP_SLOTS,
  VM_GAPS,
  VM_PLATFORMS,
  VM_SECRET_KEYS,
  VM_SOURCE_KINDS,
  vmSourceCategory,
  type PushVmConfig,
  type VmCategory,
  type VmChip,
  type VmChipSlot,
  type VmFinding,
  type VmGap,
  type VmIdleSource,
  type VmListItem,
  type VmListResponse,
  type VmObservationData,
  type VmSource,
  type VmSourceKind,
  type VmSourceSecrets,
} from '../../shared/vms';
import type { Config } from '../config';
import { requirePermission } from '../auth/context';
import { withTransaction, type DbClient } from '../db/pool';
import { audit, diff, snapshot } from '../lib/audit';
import { badRequest, clampInt, conflict, forbidden, likePattern, notFound, parse, queryString, requireUuid, SqlBuilder } from '../lib/http';
import { optUuid, reqText } from '../lib/schemas';
import { hasPlantAccess, isUnscoped } from '../lib/scope';
import { encryptSecret } from '../lib/secrets';
import { checkVmSource } from '../vms/check';
import { certInfos } from '../vms/http';
import { createVm, fillEmpty, MergeContext, reevaluateObservation } from '../vms/merge';
import { applyIgnoreRulesIfChanged, endDeadRuns, ingestFindings, RUN_ALIVE, runVmSource, vmSecretsOf, type VmDeps } from '../vms/service';
import { loadVmSettings, VM_SETTINGS_KEY, vmSettingsSchema } from '../vms/settings';

// ---------------------------------------------------------------------------- source schemas

const pem = z.string().trim().max(20_000).optional().transform((v) => v || undefined);
const httpsUrl = z
  .string()
  .trim()
  .max(500)
  .regex(/^https:\/\/[^\s/]+(:\d+)?(\/[^\s]*)?$/i, 'Expected an https:// address, e.g. https://server.example.com (credentials are never sent unencrypted)');

const configSchemas: Record<VmSourceKind, z.ZodType<Record<string, unknown>>> = {
  ad: z.object({
    url: z.string().trim().regex(/^ldaps?:\/\/[^\s/]+(:\d+)?\/?$/i, 'Expected ldaps://dc01.example.local:636 (or ldap://dc01.example.local:389 – unencrypted)'),
    baseDn: reqText(500),
    bindDn: reqText(500),
    serversOnly: z.boolean().default(true),
    caPem: pem,
    tlsVerify: z.boolean().default(true),
  }),
  azure: z
    .object({
      auth: z.enum(['managed_identity', 'client_secret']).default('managed_identity'),
      tenantId: z.string().trim().max(100).optional(),
      clientId: z.string().trim().max(100).optional(),
      managedIdentityClientId: z.string().trim().max(100).optional(),
      subscriptions: z.array(z.string().trim().regex(/^[0-9a-f-]{36}$/i, 'Subscription IDs are GUIDs')).max(500).default([]),
      includeArc: z.boolean().default(true),
      includeAzureVms: z.boolean().default(true),
    })
    .refine((c) => c.auth !== 'client_secret' || (c.tenantId && c.clientId), { message: 'Tenant ID and client ID are needed for an app registration', path: ['clientId'] })
    .refine((c) => c.includeArc || c.includeAzureVms, { message: 'Read Arc servers, Azure VMs or both', path: ['includeArc'] }),
  manageengine: z
    .object({
      variant: z.enum(['cloud', 'onprem']).default('cloud'),
      product: z.enum(['endpoint_central', 'patch_manager_plus']).default('endpoint_central'),
      baseUrl: httpsUrl,
      accountsUrl: httpsUrl.optional().or(z.literal('').transform(() => undefined)),
      clientId: z.string().trim().max(200).optional(),
      patchStatus: z.boolean().default(true),
      caPem: pem,
    })
    .refine((c) => c.variant !== 'cloud' || (c.accountsUrl && c.clientId), { message: 'The cloud variant needs the accounts URL and the client ID', path: ['clientId'] }),
  rubrik: z.object({
    url: httpsUrl,
    clientId: reqText(300),
    objectTypes: z.array(z.enum(RUBRIK_OBJECT_TYPES)).min(1).default(['vsphere', 'hyperv', 'azure', 'gcp']),
    caPem: pem,
  }),
  checkmk: z.object({
    // the site address: https://monitoring.example.com/mysite
    url: httpsUrl.refine((u) => /^https:\/\/[^/]+\/[^/\s]+/i.test(u), 'Expected the address of the Checkmk site, e.g. https://monitoring.example.com/mysite'),
    username: reqText(100),
    caPem: pem,
    details: z.boolean().default(true),
  }),
  push: z.object({ category: z.enum(VM_CATEGORIES).default('other') }),
};

const secretValue = z.string().max(8000).nullish();
const sourceSchema = z.object({
  name: reqText(100),
  kind: z.enum(VM_SOURCE_KINDS),
  enabled: z.boolean().default(true),
  auto_create: z.boolean().default(true),
  schedule_hours: z.number().int().min(0).max(720).default(6),
  config: z.record(z.string(), z.unknown()).default({}),
  /** undefined = keep, "" or null = remove, text = replace */
  secrets: z.object({ bindPassword: secretValue, clientSecret: secretValue, refreshToken: secretValue, apiToken: secretValue }).default({}),
});

const SOURCE_SELECT = `s.id, s.name, s.kind, s.enabled, s.auto_create, s.schedule_hours, s.config, s.secrets_enc, s.last_run_at, s.last_status, s.created_at,
  (SELECT count(*)::int FROM vm_observation o WHERE o.source_id = s.id) AS observations,
  (SELECT count(DISTINCT o.asset_id)::int FROM vm_observation o WHERE o.source_id = s.id AND o.state = 'linked') AS vms,
  (SELECT count(*)::int FROM vm_observation o WHERE o.source_id = s.id AND o.state = 'review') AS review,
  (SELECT row_to_json(r) FROM (SELECT id, source_id, trigger, status, started_at, finished_at, found, created, linked, review, skipped, ignored, missing, warnings, error, progress
                                FROM vm_run WHERE source_id = s.id ORDER BY started_at DESC LIMIT 1) r) AS last_run`;

function sourceDto(config: Config, row: Record<string, unknown>): VmSource {
  const { secrets_enc: enc, ...rest } = row;
  let set: (keyof VmSourceSecrets)[] = [];
  try {
    set = (Object.entries(vmSecretsOf(config, enc as string | null)) as [keyof VmSourceSecrets, string][]).filter(([, v]) => v).map(([k]) => k);
  } catch {
    set = [];
  }
  const caPem = ((rest.config ?? {}) as { caPem?: string }).caPem;
  return { ...(rest as unknown as VmSource), secrets_set: set, ca_info: certInfos(caPem) };
}

function applySecretChanges(current: VmSourceSecrets, input: z.infer<typeof sourceSchema>['secrets']): VmSourceSecrets {
  const out = { ...current };
  for (const [k, v] of Object.entries(input) as [keyof VmSourceSecrets, string | null | undefined][]) {
    if (v === undefined) continue;
    if (v) out[k] = v;
    else delete out[k];
  }
  return out;
}

/** Stored secrets – or none when they can no longer be decrypted (then they can be entered again) */
function readableSecrets(config: Config, enc: string | null): VmSourceSecrets {
  try {
    return vmSecretsOf(config, enc);
  } catch {
    return {};
  }
}

/** Same destination (URL / tenant / client) as the stored source – otherwise its secrets are not used */
function sameTarget(stored: Record<string, unknown>, next: Record<string, unknown>): boolean {
  const keys = ['url', 'baseUrl', 'accountsUrl', 'tenantId', 'clientId', 'bindDn', 'username'];
  return keys.every((k) => String(stored[k] ?? '').trim().toLowerCase() === String(next[k] ?? '').trim().toLowerCase());
}

// ---------------------------------------------------------------------------- list helpers

const isWindows = (os: string | null | undefined) => !!os && /windows/i.test(os);

interface LinkedObs {
  asset_id: string;
  source_id: string;
  category: VmCategory;
  data: VmObservationData;
  missing_since: string | null;
  source_name: string;
}

/** Chips and gaps of one VM */
export function vmChips(
  vm: { os: string | null; attributes: Record<string, unknown> },
  obs: Omit<LinkedObs, 'source_id'>[],
  active: Set<VmCategory>,
): { chips: Record<VmChipSlot, VmChip>; gaps: VmGap[]; platform: string | null; power: 'on' | 'off' | null } {
  const present = obs.filter((o) => !o.missing_since);
  const platform = (vm.attributes.platform as string | undefined) ?? present.find((o) => o.data.platform)?.data.platform ?? null;
  const os = vm.os ?? present.find((o) => o.data.os)?.data.os ?? null;
  const isAzure = platform === 'Azure' || present.some((o) => o.category === 'azure');
  const slotCategory: Record<VmChipSlot, VmCategory> = { ad: 'ad', cloud: isAzure ? 'azure' : 'arc', patch: 'patch', backup: 'backup', monitoring: 'monitoring' };
  const expected: Record<VmChipSlot, boolean> = {
    ad: active.has('ad') && isWindows(os),
    cloud: isAzure ? active.has('azure') : active.has('arc') && vm.attributes.arc_exempt !== true,
    patch: active.has('patch') && vm.attributes.patch_exempt !== true,
    backup: active.has('backup') && vm.attributes.backup !== false,
    monitoring: active.has('monitoring') && vm.attributes.monitoring_exempt !== true,
  };
  const chips = {} as Record<VmChipSlot, VmChip>;
  const gaps: VmGap[] = [];
  for (const slot of VM_CHIP_SLOTS) {
    const cat = slotCategory[slot];
    const mine = present.filter((o) => o.category === cat);
    const gone = obs.filter((o) => o.category === cat && o.missing_since);
    let chip: VmChip;
    if (mine.some((o) => (o.data.health ?? 'ok') === 'ok')) chip = { category: cat, state: 'ok', note: null };
    else if (mine.some((o) => o.data.health === 'warn')) chip = { category: cat, state: 'warn', note: mine.find((o) => o.data.health === 'warn')?.data.health_note ?? null };
    else if (mine.length) chip = { category: cat, state: 'missing', note: mine[0].data.health_note ?? 'Reported with a problem' };
    else if (expected[slot]) chip = { category: cat, state: 'missing', note: gone.length ? `No longer reported by ${gone[0].source_name} since ${String(gone[0].missing_since).slice(0, 10)}` : 'Not found' };
    else chip = { category: cat, state: 'na', note: null };
    chips[slot] = chip;
    if (chip.state === 'missing' && (expected[slot] || mine.length)) gaps.push(`${cat}_missing` as VmGap);
    if (chip.state === 'warn' && `${cat}_warn` in VM_GAPS) gaps.push(`${cat}_warn` as VmGap);
  }
  // every source has not seen it for a long time (old AD logon, silent agent, gone from the source) → probably deleted
  const isGone = obs.length > 0 && obs.every((o) => o.missing_since || o.data.stale);
  const powers = present.map((o) => o.data.power).filter(Boolean);
  const power = powers.includes('on') ? 'on' : powers.includes('off') ? 'off' : null;
  return { chips, gaps: isGone ? ['gone'] : gaps, platform, power };
}

/** Categories with at least one finding of an enabled source – only those can be "missing" */
async function activeCategories(db: DbClient): Promise<Set<VmCategory>> {
  const { rows } = await db.query<{ category: VmCategory }>(
    `SELECT DISTINCT o.category FROM vm_observation o JOIN vm_source s ON s.id = o.source_id WHERE s.enabled AND o.missing_since IS NULL`,
  );
  return new Set(rows.map((r) => r.category));
}

/** Findings a scoped user may see: linked ones by the plant of the device, the others by the plant of the name */
function scopeObservations(sql: SqlBuilder, user: CurrentUser) {
  if (isUnscoped(user)) return;
  const p = sql.p(user.plantScope);
  sql.and(`(CASE WHEN o.asset_id IS NOT NULL THEN a.plant_id = ANY(${p}::uuid[]) ELSE o.plant_id = ANY(${p}::uuid[]) END)`);
}

const OBS_SELECT = `o.id, o.source_id, s.name AS source_name, s.kind AS source_kind, o.key, o.name, o.name_key, o.category, o.plant_id, pl.code AS plant_code,
  o.data, o.state, o.asset_id, a.name AS asset_name, o.matched_by, o.review_reason, o.review_asset_id, ra.name AS review_asset_name, ra.type AS review_asset_type,
  o.ignore_rule, o.first_seen, o.last_seen, o.missing_since`;
const OBS_FROM = `FROM vm_observation o JOIN vm_source s ON s.id = o.source_id LEFT JOIN plant pl ON pl.id = o.plant_id
  LEFT JOIN asset a ON a.id = o.asset_id LEFT JOIN asset ra ON ra.id = o.review_asset_id`;

async function loadObservation(db: DbClient, user: CurrentUser, id: string, lock = false) {
  const sql = new SqlBuilder();
  sql.and(`o.id = ${sql.p(id)}`);
  scopeObservations(sql, user);
  const { rows } = await db.query(`SELECT ${OBS_SELECT}, a.plant_id AS asset_plant_id ${OBS_FROM} ${sql.whereSql()}${lock ? ' FOR UPDATE OF o' : ''}`, sql.params);
  if (!rows[0]) throw notFound('Finding');
  return rows[0] as { id: string; name: string; name_key: string; source_name: string; state: string; asset_id: string | null; plant_id: string | null; data: VmObservationData; asset_plant_id: string | null };
}

/** Changing a finding: a linked one belongs to the plant of its device, an open one to the plant of its name */
function assertObservationAccess(user: CurrentUser, o: { asset_id: string | null; asset_plant_id: string | null; plant_id: string | null }) {
  if (!hasPlantAccess(user, o.asset_id ? o.asset_plant_id : o.plant_id)) throw forbidden('This finding is outside of your plant scope');
}

const pushItemSchema = z.object({
  key: z.string().trim().min(1).max(300).optional(),
  name: z.string().trim().min(1).max(300),
  fqdn: z.string().trim().max(255).nullish(),
  os: z.string().trim().max(200).nullish(),
  ip: z.string().trim().max(64).nullish(),
  platform: z.enum(VM_PLATFORMS).nullish(),
  virtual: z.boolean().nullish(),
  vcpu: z.number().int().min(0).max(4096).nullish(),
  ram_gb: z.number().min(0).max(65536).nullish(),
  power: z.enum(['on', 'off']).nullish(),
  health: z.enum(['ok', 'warn', 'bad']).optional(),
  stale: z.boolean().optional(),
  health_note: z.string().max(300).nullish(),
  last_activity: z.string().max(40).nullish(),
  url: z.string().trim().max(500).regex(/^https?:\/\//i).nullish(),
  facts: z.array(z.tuple([z.string().max(60), z.string().max(300)])).max(20).optional(),
});

// ---------------------------------------------------------------------------- router

export function vmsRouter(pool: Pool, config: Config, deps: VmDeps = {}): Router {
  const r = Router();
  const admin = requirePermission('settings.manage');
  const writer = requirePermission('asset.write');
  /** review decisions: like editing existing devices (local administrators too) */
  const reviewer = requirePermission('asset.edit');

  // ------------------------------------------------------------ VM list
  r.get('/vms', async (req, res) => {
    const user = req.user!;
    const sql = new SqlBuilder();
    sql.and(`a.type = 'vm'`);
    if (queryString(req.query.retired) !== 'true') sql.and(`a.status <> 'retired'`);
    if (!isUnscoped(user)) sql.and(`a.plant_id = ANY(${sql.p(user.plantScope)}::uuid[])`);
    const plant = queryString(req.query.plant);
    if (plant) sql.and(`a.plant_id = ${sql.p(requireUuid(plant, 'plant'))}`);
    const q = queryString(req.query.q);
    if (q) {
      const like = sql.p(likePattern(q));
      sql.and(`(a.name ILIKE ${like} OR a.fqdn ILIKE ${like} OR a.os ILIKE ${like} OR a.ip_address ILIKE ${like})`);
    }
    const { rows: vms } = await pool.query<{ id: string; name: string; fqdn: string | null; os: string | null; status: VmListItem['status']; plant_id: string | null; plant_code: string | null; attributes: Record<string, unknown>; last_seen_at: string | null }>(
      `SELECT a.id, a.name, a.fqdn, a.os, a.status, a.plant_id, p.code AS plant_code, a.attributes, a.last_seen_at
       FROM asset a LEFT JOIN plant p ON p.id = a.plant_id ${sql.whereSql()} ORDER BY a.name`,
      sql.params,
    );
    const ids = vms.map((v) => v.id);
    const { rows: obs } = ids.length
      ? await pool.query<LinkedObs>(
          `SELECT o.asset_id, o.source_id, o.category, o.data, o.missing_since, s.name AS source_name FROM vm_observation o JOIN vm_source s ON s.id = o.source_id
           WHERE o.state = 'linked' AND s.enabled AND o.asset_id = ANY($1::uuid[])`,
          [ids],
        )
      : { rows: [] as LinkedObs[] };
    const byAsset = new Map<string, LinkedObs[]>();
    for (const o of obs) byAsset.set(o.asset_id, [...(byAsset.get(o.asset_id) ?? []), o]);
    const active = await activeCategories(pool);
    let items: VmListItem[] = vms.map((v) => {
      const mine = byAsset.get(v.id) ?? [];
      const c = vmChips(v, mine, active);
      return { id: v.id, name: v.name, fqdn: v.fqdn, os: v.os, status: v.status, plant_id: v.plant_id, plant_code: v.plant_code, platform: c.platform, last_seen_at: v.last_seen_at, power: c.power, chips: c.chips, gaps: c.gaps, sources: new Set(mine.filter((o) => !o.missing_since).map((o) => o.source_id)).size };
    });
    const platform = queryString(req.query.platform);
    if (platform) items = items.filter((i) => i.platform === platform);
    const counts: VmListResponse['counts'] = { all: items.length, review: 0 };
    for (const i of items) for (const g of i.gaps) counts[g] = (counts[g] ?? 0) + 1;
    const rs = new SqlBuilder();
    rs.and(`o.state = 'review'`);
    scopeObservations(rs, user);
    const { rows: rc } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n ${OBS_FROM} ${rs.whereSql()}`, rs.params);
    counts.review = rc[0].n;
    const gap = queryString(req.query.gap);
    if (gap === 'any') items = items.filter((i) => i.gaps.length);
    else if (gap) {
      if (!(gap in VM_GAPS)) throw badRequest('Unknown gap');
      items = items.filter((i) => i.gaps.includes(gap as VmGap));
    }
    const body: VmListResponse = { items: queryString(req.query.summary) === 'true' ? [] : items, total: items.length, counts, active_categories: [...active] };
    res.json(body);
  });

  /** What every source reports about one device (VM detail) */
  r.get('/vms/:id/sources', async (req, res) => {
    const id = requireUuid(req.params.id);
    const { rows: a } = await pool.query('SELECT plant_id, type, os, attributes FROM asset WHERE id = $1', [id]);
    if (!a[0]) throw notFound('Device');
    if (!hasPlantAccess(req.user!, a[0].plant_id)) throw forbidden('This item is outside of your plant scope');
    const { rows } = await pool.query(`SELECT ${OBS_SELECT} ${OBS_FROM} WHERE o.asset_id = $1 AND o.state = 'linked' ORDER BY o.category, s.name`, [id]);
    const active = await activeCategories(pool);
    const c = vmChips({ os: a[0].os, attributes: a[0].attributes ?? {} }, rows.map((o) => ({ ...(o as LinkedObs), asset_id: id })), active);
    // sources that are set up but deliver nothing (yet) would otherwise be invisible here
    let idle: VmIdleSource[] = [];
    if (a[0].type === 'vm') {
      const { rows: src } = await pool.query<{ id: string; name: string; kind: VmSourceKind; config: unknown; last_run_at: string | null; last_status: string | null }>(
        `SELECT s.id, s.name, s.kind, s.config, s.last_run_at, s.last_status FROM vm_source s
         WHERE s.enabled AND NOT EXISTS (SELECT 1 FROM vm_observation o WHERE o.source_id = s.id AND o.missing_since IS NULL)
         ORDER BY s.name`,
      );
      const admin = can(req.user!.role, 'settings.manage');
      idle = src.map((s) => ({ id: s.id, name: s.name, kind: s.kind, category: vmSourceCategory(s.kind, s.config), last_run_at: s.last_run_at, last_status: admin ? s.last_status : null }));
    }
    res.json({ observations: rows, chips: c.chips, gaps: c.gaps, active_categories: [...active], idle_sources: idle });
  });

  // ------------------------------------------------------------ findings / review
  r.get('/vm-observations', reviewer, async (req, res) => {
    const sql = new SqlBuilder();
    const state = queryString(req.query.state) ?? 'review';
    if (!['linked', 'review', 'ignored', 'skipped'].includes(state)) throw badRequest('Invalid state');
    sql.and(`o.state = ${sql.p(state)}`);
    const sourceId = queryString(req.query.sourceId);
    if (sourceId) sql.and(`o.source_id = ${sql.p(requireUuid(sourceId, 'sourceId'))}`);
    const q = queryString(req.query.q);
    if (q) sql.and(`o.name ILIKE ${sql.p(likePattern(q))}`);
    scopeObservations(sql, req.user!);
    const limit = clampInt(req.query.limit, 500, 1, 5000);
    const { rows } = await pool.query(`SELECT ${OBS_SELECT} ${OBS_FROM} ${sql.whereSql()} ORDER BY o.name_key, s.name LIMIT ${limit}`, sql.params);
    res.json(rows);
  });

  /** Raw record of the source (troubleshooting) */
  /** Original record – administrators only (AD descriptions, tags … can contain internal information) */
  r.get('/vm-observations/:id/raw', admin, async (req, res) => {
    const id = requireUuid(req.params.id);
    await loadObservation(pool, req.user!, id);
    const { rows } = await pool.query('SELECT raw FROM vm_observation WHERE id = $1', [id]);
    res.json({ raw: rows[0]?.raw ?? null });
  });

  r.post('/vm-observations/:id/link', reviewer, async (req, res) => {
    const id = requireUuid(req.params.id);
    const { asset_id } = parse(z.object({ asset_id: z.string().uuid() }), req.body);
    await withTransaction(pool, async (db) => {
      const o = await loadObservation(db, req.user!, id, true);
      assertObservationAccess(req.user!, o);
      const { rows: a } = await db.query('SELECT id, name, plant_id FROM asset WHERE id = $1', [asset_id]);
      if (!a[0]) throw notFound('Device');
      if (!hasPlantAccess(req.user!, a[0].plant_id)) throw forbidden('The device is outside of your plant scope');
      await db.query(`UPDATE vm_observation SET state = 'linked', asset_id = $2, matched_by = 'manual', review_reason = NULL, review_asset_id = NULL, ignore_rule = NULL WHERE id = $1`, [id, asset_id]);
      await fillEmpty(db, asset_id, o.data, o.source_name);
      await audit(db, req, { action: 'vm.link', entityType: 'asset', entityId: asset_id, entityLabel: a[0].name, plantId: a[0].plant_id, changes: { finding: `${o.name} (${o.source_name})` } });
    });
    res.json({ ok: true });
  });

  r.post('/vm-observations/:id/create', writer, async (req, res) => {
    const id = requireUuid(req.params.id);
    const opts = parse(z.object({ plant_id: optUuid }), req.body ?? {});
    const assetId = await withTransaction(pool, async (db) => {
      const o = await loadObservation(db, req.user!, id, true);
      assertObservationAccess(req.user!, o);
      if (o.state === 'linked' && o.asset_id) throw conflict('Already linked with a device');
      const plantId = opts.plant_id ?? o.plant_id;
      if (!hasPlantAccess(req.user!, plantId)) throw forbidden('Choose a plant within your scope');
      const settings = await loadVmSettings(db);
      const ctx = new MergeContext(db, settings, o.source_name);
      await ctx.load();
      const created = await createVm(ctx, { name_key: o.name_key, data: o.data }, plantId ?? null, req);
      await db.query(`UPDATE vm_observation SET state = 'linked', asset_id = $2, matched_by = 'manual', review_reason = NULL, review_asset_id = NULL, ignore_rule = NULL WHERE id = $1`, [id, created]);
      return created;
    });
    res.status(201).json({ id: assetId });
  });

  const setState = (state: 'ignored', action: string) =>
    r.post(`/vm-observations/:id/${action}`, reviewer, async (req, res) => {
      const id = requireUuid(req.params.id);
      await withTransaction(pool, async (db) => {
        const o = await loadObservation(db, req.user!, id, true);
        assertObservationAccess(req.user!, o);
        await db.query(`UPDATE vm_observation SET state = $2, asset_id = NULL, matched_by = NULL, review_reason = NULL, review_asset_id = NULL, ignore_rule = NULL WHERE id = $1`, [id, state]);
        await audit(db, req, { action: `vm.${action}`, entityType: 'vm_inventory', entityLabel: o.source_name, changes: { finding: o.name } });
      });
      res.json({ ok: true });
    });
  setState('ignored', 'ignore');

  /** "Does not belong to this VM" – stays in review and is never linked automatically again */
  r.post('/vm-observations/:id/unlink', reviewer, async (req, res) => {
    const id = requireUuid(req.params.id);
    await withTransaction(pool, async (db) => {
      const o = await loadObservation(db, req.user!, id, true);
      assertObservationAccess(req.user!, o);
      if (!o.asset_id) throw badRequest('This finding is not linked');
      if (!hasPlantAccess(req.user!, o.asset_plant_id)) throw forbidden('The device is outside of your plant scope');
      await db.query(`UPDATE vm_observation SET state = 'review', review_reason = 'unlinked', review_asset_id = asset_id, asset_id = NULL, matched_by = NULL, ignore_rule = NULL WHERE id = $1`, [id]);
      await audit(db, req, { action: 'vm.unlink', entityType: 'asset', entityId: o.asset_id, entityLabel: o.name, plantId: o.asset_plant_id, changes: { finding: `${o.name} (${o.source_name})` } });
    });
    res.json({ ok: true });
  });

  /** Back to automatic matching (also for ignored findings) */
  r.post('/vm-observations/:id/reset', reviewer, async (req, res) => {
    const id = requireUuid(req.params.id);
    const state = await withTransaction(pool, async (db) => {
      const o = await loadObservation(db, req.user!, id, true);
      assertObservationAccess(req.user!, o);
      await db.query(`UPDATE vm_observation SET state = 'review', asset_id = NULL, matched_by = NULL, review_reason = NULL, review_asset_id = NULL, ignore_rule = NULL WHERE id = $1`, [id]);
      const s = await reevaluateObservation(db, await loadVmSettings(db), id);
      await audit(db, req, { action: 'vm.reset', entityType: 'vm_inventory', entityLabel: o.source_name, changes: { finding: o.name, result: s } });
      return s;
    });
    res.json({ state });
  });

  // ------------------------------------------------------------ sources
  r.get('/vm-sources', admin, async (_req, res) => {
    // a run that stopped without finishing (restart) is shown as interrupted, not as running forever
    await endDeadRuns(pool);
    const { rows } = await pool.query(`SELECT ${SOURCE_SELECT} FROM vm_source s ORDER BY s.kind, lower(s.name)`);
    res.json(rows.map((x) => sourceDto(config, x)));
  });

  const saveSource = async (req: Request, id: string | null) => {
    const input = parse(sourceSchema, req.body);
    const cfg = parse(configSchemas[input.kind], input.config);
    return withTransaction(pool, async (db) => {
      let before: Record<string, unknown> | null = null;
      let secrets: VmSourceSecrets = {};
      if (id) {
        const { rows } = await db.query('SELECT * FROM vm_source WHERE id = $1 FOR UPDATE', [id]);
        if (!rows[0]) throw notFound('VM source');
        if (rows[0].kind !== input.kind) throw badRequest('The kind of a source cannot be changed');
        before = rows[0];
        secrets = readableSecrets(config, rows[0].secrets_enc as string | null);
      }
      secrets = applySecretChanges(secrets, input.secrets);
      const enc = Object.keys(secrets).length ? encryptSecret(config, JSON.stringify(secrets)) : null;
      const values = [input.name, input.kind, input.enabled, input.auto_create, input.schedule_hours, JSON.stringify(cfg), enc];
      const { rows } = await db
        .query(
          id
            ? `UPDATE vm_source SET name=$1, kind=$2, enabled=$3, auto_create=$4, schedule_hours=$5, config=$6, secrets_enc=$7, updated_at=now() WHERE id=$8 RETURNING id`
            : `INSERT INTO vm_source (name, kind, enabled, auto_create, schedule_hours, config, secrets_enc) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
          id ? [...values, id] : values,
        )
        .catch((e) => {
          if (e.code === '23505') throw conflict(`A VM source named "${input.name}" already exists`);
          throw e;
        });
      const pub = (x: Record<string, unknown>) => ({ name: x.name, enabled: x.enabled, auto_create: x.auto_create, schedule_hours: x.schedule_hours, config: x.config });
      const after = pub({ ...input, config: cfg });
      const changes = before ? diff(pub(before), after) : snapshot(after);
      const secretChanges = Object.entries(input.secrets).filter(([, v]) => v !== undefined).map(([k]) => k);
      if (Object.keys(changes).length || secretChanges.length)
        await audit(db, req, { action: id ? 'source.update' : 'source.create', entityType: 'settings', entityLabel: 'VM inventory', changes: { source: input.name, ...changes, ...(secretChanges.length ? { credentials: secretChanges.join(', ') } : {}) } });
      const { rows: out } = await db.query(`SELECT ${SOURCE_SELECT} FROM vm_source s WHERE s.id = $1`, [rows[0].id]);
      return sourceDto(config, out[0]);
    });
  };

  r.post('/vm-sources', admin, async (req, res) => {
    res.status(201).json(await saveSource(req, null));
  });

  r.put('/vm-sources/:id', admin, async (req, res) => {
    res.json(await saveSource(req, requireUuid(req.params.id)));
  });

  r.delete('/vm-sources/:id', admin, async (req, res) => {
    const id = requireUuid(req.params.id);
    const { rows } = await pool.query('DELETE FROM vm_source WHERE id = $1 RETURNING name', [id]);
    if (!rows[0]) throw notFound('VM source');
    await audit(pool, req, { action: 'source.delete', entityType: 'settings', entityLabel: 'VM inventory', changes: { source: rows[0].name } });
    res.status(204).end();
  });

  /** Starts a run; ?wait=true waits for the result */
  r.post('/vm-sources/:id/run', admin, async (req, res) => {
    const id = requireUuid(req.params.id);
    const { rows: s } = await pool.query('SELECT kind FROM vm_source WHERE id = $1', [id]);
    if (!s[0]) throw notFound('VM source');
    if (s[0].kind === 'push') throw badRequest('Push sources receive their data through the API');
    await endDeadRuns(pool, id);
    const { rows } = await pool.query(`SELECT 1 FROM vm_run r WHERE r.source_id = $1 AND ${RUN_ALIVE}`, [id]);
    if (rows.length) throw conflict('This source is already running – cancel the run first if it is stuck');
    const run = runVmSource(pool, config, id, 'manual', deps);
    if (queryString(req.query.wait) === 'true') return res.json(await run);
    run.catch(() => undefined);
    res.status(202).json({ started: true });
  });

  /** Stops a run: a living one at its next check (a few seconds), one that no longer shows signs of life right away */
  r.post('/vm-sources/:id/cancel', admin, async (req, res) => {
    const id = requireUuid(req.params.id);
    const { rows: s } = await pool.query('SELECT name FROM vm_source WHERE id = $1', [id]);
    if (!s[0]) throw notFound('VM source');
    const ended = await endDeadRuns(pool, id);
    const { rowCount } = await pool.query(`UPDATE vm_run r SET cancel_requested = true, progress = 'Cancelling…' WHERE r.source_id = $1 AND ${RUN_ALIVE}`, [id]);
    if (!ended && !rowCount) throw conflict('No run of this source is running');
    await audit(pool, req, { action: 'source.cancel', entityType: 'settings', entityLabel: 'VM inventory', changes: { source: s[0].name } });
    res.json({ ended, cancelling: rowCount ?? 0 });
  });

  /** "Check connection" – for a saved source or for the values in the form (stored secrets are used when none are entered) */
  r.post('/vm-sources/check', admin, async (req, res) => {
    const body = parse(sourceSchema.extend({ id: optUuid, name: z.string().max(100).optional().default('check') }), req.body);
    const cfg = parse(configSchemas[body.kind], body.config);
    let secrets: VmSourceSecrets = {};
    if (body.id) {
      const { rows } = await pool.query('SELECT kind, config, secrets_enc FROM vm_source WHERE id = $1', [body.id]);
      if (!rows[0]) throw notFound('VM source');
      if (rows[0].kind !== body.kind) throw badRequest('Different kind');
      // stored credentials only go to the address they were stored for
      if (sameTarget(rows[0].config ?? {}, cfg)) secrets = readableSecrets(config, rows[0].secrets_enc);
    }
    secrets = applySecretChanges(secrets, body.secrets);
    const settings = await loadVmSettings(pool);
    const result = await checkVmSource({ kind: body.kind, config: cfg }, settings, secrets, deps);
    await audit(pool, req, { action: 'source.check', entityType: 'settings', entityLabel: 'VM inventory', changes: { source: body.name, kind: body.kind, ok: result.ok } });
    res.json(result);
  });

  r.get('/vm-runs', admin, async (req, res) => {
    const sql = new SqlBuilder();
    const sourceId = queryString(req.query.sourceId);
    if (sourceId) sql.and(`r.source_id = ${sql.p(requireUuid(sourceId, 'sourceId'))}`);
    const limit = clampInt(req.query.limit, 30, 1, 500);
    const { rows } = await pool.query(
      `SELECT r.id, r.source_id, s.name AS source_name, r.trigger, r.status, r.started_at, r.finished_at, r.found, r.created, r.linked, r.review, r.skipped, r.missing, r.warnings, r.error
       FROM vm_run r JOIN vm_source s ON s.id = r.source_id ${sql.whereSql()} ORDER BY r.started_at DESC LIMIT ${limit}`,
      sql.params,
    );
    res.json(rows);
  });

  /** Push API: a script reports the VMs it knows (API token with "write" permission) */
  r.put('/vm-sources/:id/observations', writer, express.json({ limit: '25mb' }), async (req, res) => {
    if (!isUnscoped(req.user!)) throw forbidden('Push sources need a user or API token without plant restriction');
    const id = requireUuid(req.params.id);
    const body = parse(z.object({ items: z.array(pushItemSchema).max(50_000), complete: z.boolean().default(true) }), req.body);
    const { rows } = await pool.query('SELECT kind, config, enabled FROM vm_source WHERE id = $1', [id]);
    if (!rows[0]) throw notFound('VM source');
    if (rows[0].kind !== 'push') throw badRequest('Only push sources accept data through the API');
    if (!rows[0].enabled) throw conflict('This source is disabled');
    const category = ((rows[0].config ?? {}) as PushVmConfig).category ?? 'other';
    const findings: VmFinding[] = body.items.map((i) => ({ ...i, key: i.key ?? i.name.toLowerCase(), category, raw: i }));
    const run = await ingestFindings(pool, id, findings, body.complete);
    res.status(run.status === 'error' ? 500 : 200).json(run);
  });

  // ------------------------------------------------------------ settings
  r.get('/vm-settings', async (_req, res) => {
    res.json(await loadVmSettings(pool));
  });

  r.put('/vm-settings', admin, async (req, res) => {
    const input = parse(vmSettingsSchema, req.body);
    const before = await loadVmSettings(pool);
    await pool.query(
      `INSERT INTO app_setting (key, value, updated_at, updated_by) VALUES ($1, $2, now(), $3)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now(), updated_by = EXCLUDED.updated_by`,
      [VM_SETTINGS_KEY, JSON.stringify(input), req.user!.id],
    );
    const changes = diff(before as unknown as Record<string, unknown>, input as unknown as Record<string, unknown>);
    if (Object.keys(changes).length) await audit(pool, req, { action: 'settings.update', entityType: 'settings', entityLabel: 'VM inventory', changes });
    // changed ignore rules apply to what is already stored right away, not only from the next run
    const applied = await applyIgnoreRulesIfChanged(pool, false, req);
    res.json({ ...input, applied: applied ?? { ignored: 0, released: 0 } });
  });

  return r;
}

