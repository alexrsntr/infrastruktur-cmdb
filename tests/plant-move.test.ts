import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { login, setupTestApp, type Session } from './helpers';

/**
 * Notes, activities and files keep a copy of the plant they belong to. Moving the object to another plant must move them
 * along: otherwise the old plant keeps seeing them, the new plant does not, and deleting the old plant deletes them.
 */
let app: Express;
let pool: Pool;
let admin: Session;
let operator: Session;
let muc: { id: string };
let ham: { id: string };

const pdf = Buffer.from('%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\ntrailer << /Root 1 0 R >>\n%%EOF\n');

const plantOf = async (table: 'note' | 'activity' | 'attachment', entityId: string) =>
  (await pool.query(`SELECT plant_id FROM ${table} WHERE entity_id = $1`, [entityId])).rows.map((r) => r.plant_id as string);

beforeAll(async () => {
  ({ app, pool } = await setupTestApp());
  admin = await login(app, 'admin');
  operator = await login(app, 'operator'); // MUC only
  const plants = (await admin.get('/api/plants').expect(200)).body as { id: string; code: string }[];
  muc = plants.find((p) => p.code === 'MUC')!;
  ham = plants.find((p) => p.code === 'HAM')!;
});

afterAll(async () => {
  await pool.end();
});

describe('moving objects to another plant', () => {
  let tmp: { id: string };
  let building: { id: string; code: string; name: string };
  let floor: { id: string };
  let asset: { id: string };

  it('takes notes, activities and files of a device along', async () => {
    tmp = (await admin.post('/api/plants', { code: 'MOV', name: 'Plant to be merged' }).expect(201)).body;
    building = (await admin.post('/api/buildings', { plant_id: tmp.id, code: 'B1', name: 'Old hall' }).expect(201)).body;
    floor = (await admin.post('/api/floors', { building_id: building.id, name: 'Ground floor', level: 0 }).expect(201)).body;
    asset = (await admin.post('/api/assets', { type: 'switch', name: 'mov-sw-01', floor_id: floor.id }).expect(201)).body;
    await admin.post('/api/notes', { entity_type: 'asset', entity_id: asset.id, body: 'Uplink on port 48' }).expect(201);
    await admin.post('/api/activities', { entity_type: 'asset', entity_id: asset.id, kind: 'maintenance', title: 'Replace fan of mov-sw-01' }).expect(201);
    await admin.agent.post('/api/attachments').set('x-csrf-token', admin.csrf).field('entityType', 'asset').field('entityId', asset.id).attach('file', pdf, 'config.pdf').expect(201);
    expect(await operator.get(`/api/activities?status=open`).expect(200).then((r) => JSON.stringify(r.body))).not.toContain('Replace fan of mov-sw-01');

    const full = (await admin.get(`/api/assets/${asset.id}`).expect(200)).body;
    const target = (await admin.get(`/api/plants/${muc.id}`).expect(200)).body.buildings[0];
    await admin.put(`/api/assets/${asset.id}`, { ...full, plant_id: muc.id, building_id: target.id, floor_id: null, map_x: null, map_y: null }).expect(200);

    expect(await plantOf('note', asset.id)).toEqual([muc.id]);
    expect(await plantOf('activity', asset.id)).toEqual([muc.id]);
    expect(await plantOf('attachment', asset.id)).toEqual([muc.id]);
    // the MUC operator now sees the open activity of the device that moved to MUC
    expect(await operator.get(`/api/activities?status=open`).expect(200).then((r) => JSON.stringify(r.body))).toContain('Replace fan of mov-sw-01');
  });

  it('takes the entries of a building and its floors along', async () => {
    await admin.post('/api/notes', { entity_type: 'building', entity_id: building.id, body: 'Key at the gate' }).expect(201);
    await admin.post('/api/notes', { entity_type: 'floor', entity_id: floor.id, body: 'Patch room behind the stairs' }).expect(201);
    await admin.put(`/api/buildings/${building.id}`, { plant_id: ham.id, code: building.code, name: building.name }).expect(200);
    expect(await plantOf('note', building.id)).toEqual([ham.id]);
    expect(await plantOf('note', floor.id)).toEqual([ham.id]);
  });

  it('keeps them when the old plant is deleted afterwards', async () => {
    await admin.del(`/api/plants/${tmp.id}`).expect(204);
    expect(await plantOf('note', asset.id)).toEqual([muc.id]);
    expect(await plantOf('activity', asset.id)).toEqual([muc.id]);
    expect(await plantOf('attachment', asset.id)).toEqual([muc.id]);
    expect(await plantOf('note', building.id)).toEqual([ham.id]);
    expect(await plantOf('note', floor.id)).toEqual([ham.id]);
  });
});
