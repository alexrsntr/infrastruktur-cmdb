import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { login, setupTestApp, type Session } from './helpers';
import { safeReturnTo } from '../shared/returnTo';
import { diff } from '../server/lib/audit';
import { toJson } from '../server/services/tabular';

/** Fixes from the security and code review (December 2026). */
let app: Express;
let pool: Pool;
let editor: Session;
let viewer: Session;
let local: Session;
let muc: { id: string };

beforeAll(async () => {
  ({ app, pool } = await setupTestApp());
  editor = await login(app, 'editor');
  viewer = await login(app, 'viewer');
  local = await login(app, 'local'); // local administrator of MUC
  const plants = (await editor.get('/api/plants').expect(200)).body as { id: string; code: string }[];
  muc = plants.find((p) => p.code === 'MUC')!;
});

afterAll(async () => {
  await pool.end();
});

describe('review fixes', () => {
  it('returns only to pages of this app after signing in', () => {
    for (const bad of ['//evil.example', '/\\evil.example', '/\t/evil.example', '/\n/evil.example', '/.//evil.example', '/a/..//evil.example', '/%2e//evil.example', 'https://evil.example', 'evil'])
      expect(safeReturnTo(bad)).toBe('/');
    expect(safeReturnTo('/assets?q=core switch#ports')).toBe('/assets?q=core switch#ports');
  });

  it('records changes of real *_name columns in the audit log, but not joined display names', () => {
    expect(diff({ common_name: 'old.example.com', plant_name: 'Munich' }, { common_name: 'new.example.com', plant_name: 'Hamburg' })).toEqual({
      common_name: { from: 'old.example.com', to: 'new.example.com' },
    });
  });

  it('leaves internal fields out of JSON exports unless the sheet shows them as a column', () => {
    const out = toJson([
      { name: 'History', columns: [{ key: 'action', header: 'Action' }], rows: [{ action: 'update', ip: '10.1.2.3' }] },
      { name: 'Attachments', columns: [{ key: 'file_name', header: 'File' }], rows: [{ file_name: 'a.pdf', storage_key: 'MUC/1/a.pdf' }] },
      { name: 'Audit log', columns: [{ key: 'ip', header: 'IP address' }], rows: [{ ip: '10.1.2.3' }] },
    ]);
    expect(out).toEqual({ History: [{ action: 'update' }], Attachments: [{ file_name: 'a.pdf' }], 'Audit log': [{ ip: '10.1.2.3' }] });
  });

  it('answers malformed JSON with 400 instead of 500', async () => {
    const res = await editor.agent.post('/api/notes').set('x-csrf-token', editor.csrf).set('content-type', 'application/json').send('{"body":');
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not valid JSON/);
  });

  it('ignores sort keys that are not columns', async () => {
    for (const sort of ['constructor', '__proto__', 'toString']) await viewer.get(`/api/assets?sort=${sort}`).expect(200);
  });

  it('stores a truncated GIF as an ordinary file instead of failing', async () => {
    const res = await editor.agent
      .post('/api/attachments')
      .set('x-csrf-token', editor.csrf)
      .field('entityType', 'plant')
      .field('entityId', muc.id)
      .attach('file', Buffer.from('GIF89a'), 'tiny.gif');
    expect(res.status).toBe(201);
  });

  it('does not let local administrators remove a data-center room by sending another room’s id twice', async () => {
    const [dc] = (await local.get(`/api/datacenters?plantId=${muc.id}`).expect(200)).body;
    const detail = (await local.get(`/api/datacenters/${dc.id}`).expect(200)).body;
    const site = (s: { id: string; name: string; role: string; building_id: string; room: string }) => ({
      id: s.id,
      name: s.name,
      role: s.role,
      building_id: s.building_id,
      room: s.room,
    });
    const [a, b] = detail.sites;
    const body = (sites: object[]) => ({ plant_id: muc.id, name: detail.name, kind: detail.kind, description: detail.description, sites });
    await local.put(`/api/datacenters/${dc.id}`, body([site(a), { ...site(b), id: a.id }])).expect(403);
    expect((await local.get(`/api/datacenters/${dc.id}`).expect(200)).body.sites).toHaveLength(2);
    await local.put(`/api/datacenters/${dc.id}`, body([site(a), { ...site(b), room: 'Server room 2 (east)' }])).expect(200);
  });
});
