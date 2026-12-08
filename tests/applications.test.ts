import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { licenseAttention, licenseState } from '../shared/applications';
import { login, setupTestApp, type Session } from './helpers';

let app: Express;
let pool: Pool;
let admin: Session;
let editor: Session;
let viewer: Session;
let muc: { id: string };

const find = async (name: string) => (await viewer.get(`/api/assets?q=${encodeURIComponent(name)}`).expect(200)).body.items.find((a: { name: string }) => a.name === name) as { id: string };
const make = async (name: string, type = 'switch') => (await editor.post('/api/assets', { type, name, plant_id: muc.id }).expect(201)).body as { id: string };
const relate = (source: string, target: string, relation: string) => editor.post('/api/relations', { source_id: source, target_id: target, relation }).expect(201);

beforeAll(async () => {
  ({ app, pool } = await setupTestApp());
  admin = await login(app, 'admin');
  editor = await login(app, 'editor');
  viewer = await login(app, 'viewer');
  muc = ((await viewer.get('/api/plants').expect(200)).body as { id: string; code: string }[]).find((p) => p.code === 'MUC')!;
});

afterAll(async () => {
  await pool.end();
});

describe('impact analysis', () => {
  it('follows uplink, runs_on, powered_by and depends_on transitively, cycles included', async () => {
    const ups = await make('imp-ups', 'ups');
    const core = await make('imp-core');
    const access = await make('imp-access');
    const ap = await make('imp-ap', 'access_point');
    const host = await make('imp-host', 'server');
    const vm = await make('imp-vm', 'vm');
    const peer = await make('imp-peer');
    await relate(core.id, ups.id, 'powered_by');
    await relate(host.id, ups.id, 'powered_by');
    await relate(access.id, core.id, 'uplink');
    await relate(ap.id, access.id, 'uplink');
    await relate(vm.id, host.id, 'runs_on');
    await relate(core.id, peer.id, 'redundant_with');
    await relate(peer.id, core.id, 'connected_to'); // not a dependency
    await relate(ups.id, ap.id, 'depends_on'); // a (silly) cycle must not loop forever

    const appRes = (await editor.post('/api/applications', { name: 'Imp ERP', criticality: 'critical', plant_id: muc.id }).expect(201)).body;
    await editor.post(`/api/applications/${appRes.id}/assets`, { asset_id: vm.id, role: 'App server' }).expect(204);

    const impact = (await viewer.get(`/api/assets/${ups.id}/impact`).expect(200)).body;
    const byName = Object.fromEntries(impact.affected.map((a: { name: string; depth: number; via_name: string; relation: string }) => [a.name, [a.depth, a.via_name, a.relation]]));
    expect(byName).toEqual({
      'imp-core': [1, 'imp-ups', 'powered_by'],
      'imp-host': [1, 'imp-ups', 'powered_by'],
      'imp-access': [2, 'imp-core', 'uplink'],
      'imp-vm': [2, 'imp-host', 'runs_on'],
      'imp-ap': [3, 'imp-access', 'uplink'],
    });
    expect(impact.applications).toEqual([expect.objectContaining({ name: 'Imp ERP', assets: ['imp-vm'] })]);

    const coreImpact = (await viewer.get(`/api/assets/${core.id}/impact`).expect(200)).body;
    // through the cycle (UPS depends on the AP) everything fails
    expect(coreImpact.affected.map((a: { name: string }) => a.name).sort()).toEqual(['imp-access', 'imp-ap', 'imp-host', 'imp-ups', 'imp-vm']);
    expect(coreImpact.redundant).toEqual([{ id: peer.id, name: 'imp-peer' }]);

    // the application needs the VM, the host and the UPS (and everything the UPS "depends on" in this cycle)
    const detail = (await viewer.get(`/api/applications/${appRes.id}`).expect(200)).body;
    expect(detail.assets).toEqual([expect.objectContaining({ name: 'imp-vm', role: 'App server' })]);
    expect(detail.dependencies.slice(0, 2).map((d: { name: string; for_name: string }) => [d.name, d.for_name])).toEqual([
      ['imp-host', 'imp-vm'],
      ['imp-ups', 'imp-vm'],
    ]);
  });

  it('finds the seeded applications of a host', async () => {
    const host = await find('muc-esx01');
    const impact = (await viewer.get(`/api/assets/${host.id}/impact`).expect(200)).body;
    expect(impact.affected.length).toBeGreaterThan(0);
    expect(impact.affected.filter((a: { depth: number }) => a.depth === 1).every((a: { relation: string; type: string }) => a.relation === 'runs_on' && a.type === 'vm')).toBe(true);
    expect(impact.applications.length).toBeGreaterThan(0);
  });
});

describe('applications', () => {
  it('lists, filters, updates and deletes applications with audit trail', async () => {
    const list = (await viewer.get('/api/applications').expect(200)).body as { name: string; asset_count: number }[];
    expect(list.map((a) => a.name)).toEqual(expect.arrayContaining(['Active Directory', 'SAP ERP', 'MES MUC']));
    expect(list.find((a) => a.name === 'Active Directory')!.asset_count).toBe(6);

    const created = (await editor.post('/api/applications', { name: 'Ticketing', owner: 'Service Desk', url: 'https://tickets.example.com' }).expect(201)).body;
    await editor.post('/api/applications', { name: 'ticketing' }).expect(409);
    await editor.post('/api/applications', { name: 'Bad link', url: 'javascript:alert(1)' }).expect(400);
    await viewer.post('/api/applications', { name: 'Nope' }).expect(403);
    await editor.put(`/api/applications/${created.id}`, { name: 'Ticketing', owner: 'Service Desk', criticality: 'high', url: 'https://tickets.example.com' }).expect(200);

    const host = await find('muc-esx02');
    await editor.post(`/api/applications/${created.id}/assets`, { asset_id: host.id }).expect(204);
    expect((await viewer.get(`/api/applications?assetId=${host.id}`).expect(200)).body.map((a: { name: string }) => a.name)).toContain('Ticketing');
    await editor.del(`/api/applications/${created.id}/assets/${host.id}`).expect(204);

    const history = (await viewer.get(`/api/applications/${created.id}/history`).expect(200)).body.map((h: { action: string }) => h.action);
    expect(history).toEqual(expect.arrayContaining(['create', 'update', 'application.link', 'application.unlink']));
    await editor.del(`/api/applications/${created.id}`).expect(204);
    await viewer.get(`/api/applications/${created.id}`).expect(404);
    expect(admin).toBeTruthy();
  });

  it('stores whether an application needs a license and until when it is valid', async () => {
    type App = { id: string; licensed: boolean; license_valid_until: string | null };
    const plain = (await editor.post('/api/applications', { name: 'Lic none' }).expect(201)).body as App;
    expect(plain).toMatchObject({ licensed: false, license_valid_until: null });

    const created = (await editor.post('/api/applications', { name: 'Lic CAD', licensed: true, license_valid_until: '2027-03-31' }).expect(201)).body as App;
    expect(created).toMatchObject({ licensed: true, license_valid_until: '2027-03-31' });
    expect((await viewer.get(`/api/applications/${created.id}`).expect(200)).body).toMatchObject({ licensed: true, license_valid_until: '2027-03-31' });
    expect((await viewer.get('/api/applications?q=Lic%20CAD').expect(200)).body[0]).toMatchObject({ licensed: true, license_valid_until: '2027-03-31' });

    // licensed without a date = perpetual license
    const perpetual = (await editor.post('/api/applications', { name: 'Lic perpetual', licensed: true }).expect(201)).body as App;
    expect(perpetual).toMatchObject({ licensed: true, license_valid_until: null });
    // a date alone means licensed
    expect((await editor.post('/api/applications', { name: 'Lic date only', license_valid_until: '2028-01-01' }).expect(201)).body).toMatchObject({ licensed: true, license_valid_until: '2028-01-01' });
    await editor.post('/api/applications', { name: 'Lic bad date', licensed: true, license_valid_until: '31.03.2027' }).expect(400);

    // renewal, then no license any more: the date goes with it
    await editor.put(`/api/applications/${created.id}`, { name: 'Lic CAD', licensed: true, license_valid_until: '2028-03-31' }).expect(200);
    const off = (await editor.put(`/api/applications/${created.id}`, { name: 'Lic CAD', licensed: false, license_valid_until: '2028-03-31' }).expect(200)).body as App;
    expect(off).toMatchObject({ licensed: false, license_valid_until: null });

    const changes = (await viewer.get(`/api/applications/${created.id}/history`).expect(200)).body
      .filter((h: { action: string }) => h.action === 'update')
      .map((h: { changes: Record<string, unknown> }) => h.changes);
    expect(changes).toEqual([
      { licensed: { from: true, to: false }, license_valid_until: { from: '2028-03-31', to: null } },
      { license_valid_until: { from: '2027-03-31', to: '2028-03-31' } },
    ]);

    // the database refuses a date without a license
    await expect(pool.query(`UPDATE application SET license_valid_until = '2030-01-01' WHERE id = $1`, [created.id])).rejects.toThrow(/application_license_date_check/);
  });

  it('derives the license state from the end date', () => {
    const at = (licensed: boolean, until: string | null) => licenseState({ licensed, license_valid_until: until }, '2026-12-08');
    expect(at(false, null)).toBe('none');
    expect(at(true, null)).toBe('perpetual');
    expect(at(true, '2026-12-07')).toBe('expired');
    expect(at(true, '2026-12-08')).toBe('expiring'); // still valid on its last day
    expect(at(true, '2027-03-08')).toBe('expiring'); // 90 days
    expect(at(true, '2027-03-09')).toBe('valid');
  });

  it('needs attention for licenses that end within 90 days or have ended, except for retired applications', () => {
    const at = (status: 'production' | 'planned' | 'retired', until: string | null, licensed = true) =>
      licenseAttention({ status, licensed, license_valid_until: until }, '2026-12-08');
    expect(at('production', '2026-12-18')).toBe('expiring');
    expect(at('planned', '2026-12-18')).toBe('expiring');
    expect(at('production', '2026-11-30')).toBe('expired');
    expect(at('retired', '2026-11-30')).toBeNull();
    expect(at('production', '2031-11-01')).toBeNull();
    expect(at('production', null)).toBeNull(); // perpetual
    expect(at('production', null, false)).toBeNull();
  });

  it('has licenses in the demo data', async () => {
    const list = (await viewer.get('/api/applications').expect(200)).body as { name: string; licensed: boolean; license_valid_until: string | null }[];
    expect(list.find((a) => a.name === 'SAP ERP')).toMatchObject({ licensed: true, license_valid_until: expect.stringMatching(/^\d{4}-12-31$/) });
    expect(list.find((a) => a.name === 'Active Directory')).toMatchObject({ licensed: false, license_valid_until: null });
  });

  it('hides applications of other plants from scoped users', async () => {
    const other = ((await viewer.get('/api/plants').expect(200)).body as { id: string; code: string }[]).find((p) => p.code !== 'MUC')!;
    await login(app, 'operator');
    const users = (await admin.get('/api/users').expect(200)).body as { id: string; display_name: string; role: string }[];
    const scopedUser = users.find((u) => u.role === 'operator')!;
    await admin.put(`/api/users/${scopedUser.id}`, { role: 'operator', plant_scope: [muc.id], active: true }).expect(200);
    const operator = await login(app, 'operator');
    const names = (await operator.get('/api/applications').expect(200)).body.map((a: { name: string }) => a.name);
    expect(names).toContain('MES MUC');
    expect(names).toContain('SAP ERP'); // central applications are visible to everyone
    const foreign = (await admin.get(`/api/applications?plantId=${other.id}`).expect(200)).body[0];
    await operator.get(`/api/applications/${foreign.id}`).expect(404);
  });
});
