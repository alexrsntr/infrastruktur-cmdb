import type { Pool } from 'pg';
import type { Config } from '../config';
import { withTransaction } from '../db/pool';
import { audit } from '../lib/audit';
import { log } from '../lib/log';
import { decryptSecret } from '../lib/secrets';
import type {
  AdVmConfig,
  AzureVmConfig,
  CheckmkVmConfig,
  ManageEngineVmConfig,
  RubrikVmConfig,
  VmFinding,
  VmRun,
  VmSettings,
  VmSourceKind,
  VmSourceSecrets,
} from '../../shared/vms';
import { collectAdVms } from './connectors/ad';
import { collectAzureVms } from './connectors/azure';
import { collectCheckmkVms } from './connectors/checkmk';
import { collectManageEngineVms } from './connectors/manageengine';
import { collectRubrikVms } from './connectors/rubrik';
import type { CollectOptions, CollectResult, VmDeps } from './connectors/types';
import { networkHint, VmSourceError } from './http';
import { applyIgnoreRules, emptyStats, MergeContext, mergeFindings, type MergeStats } from './merge';
import { loadVmSettings } from './settings';
import { normalizeVmName } from '../../shared/vms';

export type { VmDeps };

export interface VmSourceRow {
  id: string;
  name: string;
  kind: VmSourceKind;
  enabled: boolean;
  auto_create: boolean;
  schedule_hours: number;
  config: Record<string, unknown>;
  secrets_enc: string | null;
}

export function vmSecretsOf(config: Config, enc: string | null): VmSourceSecrets {
  if (!enc) return {};
  const plain = decryptSecret(config, enc);
  if (!plain) throw new VmSourceError('The stored credentials cannot be decrypted (SETTINGS_ENCRYPTION_KEY changed?) – enter them again', 'auth');
  return JSON.parse(plain) as VmSourceSecrets;
}

/** Asks the source. probe = only the first page ("Check connection"). */
export async function collectFindings(
  source: Pick<VmSourceRow, 'kind' | 'config'>,
  settings: VmSettings,
  secrets: VmSourceSecrets,
  deps: VmDeps,
  probe = false,
  extra: Pick<CollectOptions, 'vmNames' | 'previousDetails' | 'progress' | 'cancelled'> = {},
): Promise<CollectResult> {
  const opts: CollectOptions = { settings, secrets, deps, probe, ...extra };
  switch (source.kind) {
    case 'ad':
      return collectAdVms(source.config as unknown as AdVmConfig, opts);
    case 'azure':
      return collectAzureVms(source.config as unknown as AzureVmConfig, opts);
    case 'manageengine':
      return collectManageEngineVms(source.config as unknown as ManageEngineVmConfig, opts);
    case 'rubrik':
      return collectRubrikVms(source.config as unknown as RubrikVmConfig, opts);
    case 'checkmk':
      return collectCheckmkVms(source.config as unknown as CheckmkVmConfig, opts);
    case 'push':
      throw new VmSourceError('Push sources receive their data through the API (PUT /api/vm-sources/:id/observations)', 'query');
  }
}

/** Error text with hint, for the run and the source status */
export function describeError(err: unknown): string {
  const e = err as Error & { hint?: string | null };
  const hint = e instanceof VmSourceError ? e.hint : networkHint(err);
  return `${e?.message ?? String(err)}${hint ? `\nHint: ${hint}` : ''}`.slice(0, 2000);
}

const RUN_COLUMNS = 'id, source_id, trigger, status, started_at, finished_at, found, created, linked, review, skipped, ignored, missing, warnings, error, progress';

/**
 * A run that still shows signs of life: it writes a heartbeat every 5 s. A run without heartbeat for 5 minutes
 * (process restarted, crashed) is dead and no longer blocks the source. Use with the table alias r.
 */
export const RUN_ALIVE = `(r.status = 'running' AND coalesce(r.heartbeat_at, r.started_at) > now() - interval '5 minutes')`;

/** Ends runs that are no longer alive (all, or those of one source) */
export async function endDeadRuns(pool: Pool, sourceId: string | null = null): Promise<number> {
  const { rowCount } = await pool.query(
    `UPDATE vm_run r SET status = 'error', finished_at = now(), progress = NULL, error = 'Interrupted – the run stopped (e.g. restart of the web app) or was cancelled'
     WHERE r.status = 'running' AND NOT ${RUN_ALIVE} AND ($1::uuid IS NULL OR r.source_id = $1)`,
    [sourceId],
  );
  return rowCount ?? 0;
}

/** Heartbeat, progress and "cancel requested" of a running run */
class RunControl {
  cancelled = false;
  private text: string | null = null;
  private last = 0;
  private writing = false;
  private timer: ReturnType<typeof setInterval>;

  constructor(
    private pool: Pool,
    private runId: string,
    intervalMs = 5000,
  ) {
    this.timer = setInterval(() => void this.write(true), intervalMs);
    this.timer.unref();
    void this.write(true);
  }

  progress = (text: string) => {
    this.text = text.slice(0, 300);
    void this.write(false);
  };

  isCancelled = () => this.cancelled;

  private async write(force: boolean) {
    if (this.writing || (!force && Date.now() - this.last < 2000)) return;
    this.writing = true;
    this.last = Date.now();
    try {
      const { rows } = await this.pool.query<{ cancel_requested: boolean }>(
        `UPDATE vm_run SET heartbeat_at = now(), progress = coalesce($2, progress) WHERE id = $1 AND status = 'running' RETURNING cancel_requested`,
        [this.runId, this.text],
      );
      if (rows[0]?.cancel_requested) this.cancelled = true;
    } catch {
      // a missed heartbeat does not stop the run
    } finally {
      this.writing = false;
    }
  }

  stop() {
    clearInterval(this.timer);
  }
}

const CANCELLED = 'Cancelled by an administrator';

async function finishRun(pool: Pool, source: VmSourceRow, runId: string, trigger: string, stats: MergeStats, warnings: string[], error: string | null): Promise<VmRun> {
  const status = error ? 'error' : 'ok';
  const { rows } = await pool.query<VmRun>(
    `UPDATE vm_run SET status = $2, finished_at = now(), found = $3, created = $4, linked = $5, review = $6, skipped = $7, missing = $8, warnings = $9, error = $10, ignored = $11, progress = NULL
     WHERE id = $1 RETURNING ${RUN_COLUMNS}`,
    [runId, status, stats.found, stats.created, stats.linked, stats.review, stats.skipped, stats.missing, warnings.slice(0, 50).map((w) => w.slice(0, 500)), error, stats.ignored],
  );
  const summary = error
    ? `Failed: ${error.split('\n')[0]}`
    : `${stats.found} found · ${stats.created} created · ${stats.linked} linked · ${stats.review} to review${stats.ignored ? ` · ${stats.ignored} ignored by rule` : ''}${warnings.length ? ` · ${warnings.length} warning(s)` : ''}`;
  await pool.query('UPDATE vm_source SET last_run_at = now(), last_status = $2 WHERE id = $1', [source.id, summary.slice(0, 500)]);
  await audit(pool, null, { action: 'run', entityType: 'vm_inventory', entityId: source.id, entityLabel: source.name, changes: { trigger, status, ...stats, warnings: warnings.length, error } });
  return rows[0];
}

async function loadSource(pool: Pool, sourceId: string): Promise<VmSourceRow> {
  const { rows } = await pool.query<VmSourceRow>('SELECT id, name, kind, enabled, auto_create, schedule_hours, config, secrets_enc FROM vm_source WHERE id = $1', [sourceId]);
  if (!rows[0]) throw new Error('VM source not found');
  return rows[0];
}

/** One merge at a time: sources that report the same new VM in parallel must not create it twice */
const MERGE_LOCK_ID = 727_008;

/**
 * Stores and merges findings in one transaction.
 * complete: the list is everything the source knows – what it no longer reports gets "missing since".
 * An empty list never counts as complete (a source that suddenly reports nothing is broken, not empty).
 */
async function merge(pool: Pool, source: VmSourceRow, findings: VmFinding[], complete: boolean, warnings: string[]): Promise<MergeStats> {
  return withTransaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock($1)', [MERGE_LOCK_ID]);
    let full = complete;
    if (full && !findings.length) {
      const { rows } = await db.query<{ n: number }>('SELECT count(*)::int AS n FROM vm_observation WHERE source_id = $1 AND missing_since IS NULL', [source.id]);
      if (rows[0].n > 0) {
        full = false;
        warnings.push('The source reported nothing – the known VMs are not marked as missing. Check the account / permissions.');
      }
    }
    const settings = await loadVmSettings(db);
    const ctx = new MergeContext(db, settings, source.name);
    await ctx.load();
    const stats = await mergeFindings(ctx, source.id, source.auto_create, findings, full);
    warnings.push(...ctx.warnings);
    return stats;
  });
}

/** Runs one source: ask it, store what it reports, merge onto the VMs. */
export async function runVmSource(pool: Pool, config: Config, sourceId: string, trigger: 'manual' | 'schedule', deps: VmDeps = {}): Promise<VmRun> {
  const source = await loadSource(pool, sourceId);
  const { rows: runs } = await pool.query<{ id: string }>(`INSERT INTO vm_run (source_id, trigger, heartbeat_at, progress) VALUES ($1, $2, now(), 'Starting…') RETURNING id`, [sourceId, trigger]);
  const control = new RunControl(pool, runs[0].id, deps.heartbeatMs);
  let stats: MergeStats = emptyStats();
  let warnings: string[] = [];
  let error: string | null = null;
  try {
    const settings = await loadVmSettings(pool);
    const extra: Pick<CollectOptions, 'vmNames' | 'previousDetails' | 'progress' | 'cancelled'> = { progress: control.progress, cancelled: control.isCancelled };
    if (source.kind === 'checkmk') {
      // Checkmk reads CPU / RAM / disk per VM: only for the VMs the CMDB knows (and names that look like VMs) …
      const { rows } = await pool.query<{ name: string; fqdn: string | null }>(`SELECT name, fqdn FROM asset WHERE type = 'vm' AND status <> 'retired'`);
      extra.vmNames = new Set(rows.flatMap((r) => [normalizeVmName(r.name).key, normalizeVmName(r.fqdn).key]).filter(Boolean));
      // … and keeps the values of the last runs that are still fresh
      const { rows: prev } = await pool.query<{ key: string; details: { at: string; facts: [string, string][] } }>(
        `SELECT key, data->'details' AS details FROM vm_observation WHERE source_id = $1 AND jsonb_typeof(data->'details') = 'object'`,
        [source.id],
      );
      extra.previousDetails = new Map(prev.map((p) => [p.key, p.details]));
    }
    control.progress('Asking the source…');
    const result = await collectFindings(source, settings, vmSecretsOf(config, source.secrets_enc), deps, false, extra);
    if (control.cancelled) throw new VmSourceError(CANCELLED, 'query');
    warnings = [...result.warnings];
    if (result.partial) warnings.push('Incomplete read – VMs that were not reported this time are not marked as missing');
    control.progress(`Merging ${result.found.length} findings…`);
    stats = await merge(pool, source, result.found, !result.partial, warnings);
  } catch (err) {
    error = control.cancelled ? CANCELLED : describeError(err);
    log.warn('vm inventory: run failed', { source: source.name, error: error.split('\n')[0] });
  } finally {
    control.stop();
  }
  return finishRun(pool, source, runs[0].id, trigger, stats, warnings, error);
}

/** Push API: findings delivered by a script. complete = the list is everything this source knows. */
export async function ingestFindings(pool: Pool, sourceId: string, findings: VmFinding[], complete: boolean): Promise<VmRun> {
  const source = await loadSource(pool, sourceId);
  const { rows: runs } = await pool.query<{ id: string }>(`INSERT INTO vm_run (source_id, trigger) VALUES ($1, 'push') RETURNING id`, [sourceId]);
  let stats: MergeStats = emptyStats();
  let error: string | null = null;
  const warnings: string[] = [];
  try {
    stats = await merge(pool, source, findings, complete, warnings);
  } catch (err) {
    error = describeError(err);
  }
  return finishRun(pool, source, runs[0].id, 'push', stats, warnings, error);
}

// ---------------------------------------------------------------------------- ignore rules

/** Remembers which ignore rules were last applied to the stored findings */
const RULES_APPLIED_KEY = 'vm_inventory_rules_applied';

/**
 * Applies the "ignore automatically" rules to the stored findings – when they changed since the last time
 * (new defaults after an update, saved rules) or always with force. Serialised with the source runs.
 */
export async function applyIgnoreRulesIfChanged(pool: Pool, force = false, req: Parameters<typeof audit>[1] = null): Promise<{ ignored: number; released: number } | null> {
  return withTransaction(pool, async (db) => {
    await db.query('SELECT pg_advisory_xact_lock($1)', [MERGE_LOCK_ID]);
    const settings = await loadVmSettings(db);
    const fingerprint = JSON.stringify(settings.ignoreRules);
    if (!force) {
      const { rows } = await db.query<{ value: { rules?: string } }>('SELECT value FROM app_setting WHERE key = $1', [RULES_APPLIED_KEY]);
      if (rows[0]?.value?.rules === fingerprint) return null;
    }
    const result = await applyIgnoreRules(db, settings);
    await db.query(
      `INSERT INTO app_setting (key, value, updated_at) VALUES ($1, $2, now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [RULES_APPLIED_KEY, JSON.stringify({ rules: fingerprint })],
    );
    if (result.ignored || result.released)
      await audit(db, req, { action: 'rules.apply', entityType: 'vm_inventory', entityLabel: 'Ignore rules', changes: { ignored: result.ignored, matched_again: result.released } });
    return result;
  });
}

// ---------------------------------------------------------------------------- schedule

const LOCK_ID = 727_007;

/** Runs every enabled source whose interval has passed. Only one instance does this at a time. */
export async function runDueVmSources(pool: Pool, config: Config, deps: VmDeps = {}): Promise<number> {
  const lock = await pool.connect();
  try {
    const { rows } = await lock.query<{ ok: boolean }>('SELECT pg_try_advisory_lock($1) AS ok', [LOCK_ID]);
    if (!rows[0].ok) return 0;
    try {
      await endDeadRuns(pool);
      // new or changed ignore rules (e.g. the defaults of an update) also clean up what is already stored
      await applyIgnoreRulesIfChanged(pool).catch((err) => log.warn('vm inventory: ignore rules not applied', { error: (err as Error).message }));
      const { rows: due } = await pool.query<{ id: string }>(
        `SELECT s.id FROM vm_source s
         WHERE s.enabled AND s.kind <> 'push' AND s.schedule_hours > 0
           AND (s.last_run_at IS NULL OR s.last_run_at + make_interval(hours => s.schedule_hours) <= now())
           AND NOT EXISTS (SELECT 1 FROM vm_run r WHERE r.source_id = s.id AND ${RUN_ALIVE})
         ORDER BY s.last_run_at NULLS FIRST`,
      );
      for (const s of due) await runVmSource(pool, config, s.id, 'schedule', deps);
      return due.length;
    } finally {
      await lock.query('SELECT pg_advisory_unlock($1)', [LOCK_ID]).catch(() => undefined);
    }
  } finally {
    lock.release();
  }
}

export function startVmScheduler(pool: Pool, config: Config, deps: VmDeps = {}): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await runDueVmSources(pool, config, deps);
    } catch (err) {
      log.error('vm inventory: scheduler failed', { error: (err as Error).message });
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 90_000);
  const timer = setInterval(tick, 5 * 60_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
