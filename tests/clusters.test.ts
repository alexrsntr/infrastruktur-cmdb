import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Express } from 'express';
import type { Pool } from 'pg';
import type { DatacenterDetail } from '../shared/datacenters';
import { ASSET_TYPES, type AssetDetail } from '../shared/model';
import { login, setupTestApp, type Session } from './helpers';

/** Clusters as objects: hosts are members, the cluster uses storage, VMs run on it */

let app: Express;
let pool: Pool;
let editor: Session;
let viewer: Session;
let muc: { id: string };
const ids: Record<string, string> = {};

const create = async (body: Record<string, unknown>) => (await editor.post('/api/assets', { plant_id: muc.id, ...body }).expect(201)).body.id as string;
const relate = (source: string, target: string, relation: string) => editor.post('/api/relations', { source_id: ids[source], target_id: ids[target], relation });
const detail = async (name: string) => (await viewer.get(`/api/assets/${ids[name]}`).expect(200)).body as AssetDetail;

beforeAll(async () => {
  ({ app, pool } = await setupTestApp());
  editor = await login(app, 'editor');
  viewer = await login(app, 'viewer');
  muc = ((await viewer.get('/api/plants').expect(200)).body as { id: string; code: string }[]).find((p) => p.code === 'MUC')!;
});

afterAll(async () => {
  await pool.end();
});

describe('clusters', () => {
  it('a cluster is a device of its own – logical, never in a rack', async () => {
    expect(ASSET_TYPES.cluster).toMatchObject({ label: 'Cluster', slug: 'clusters', category: 'compute', physical: false });
    const rack = (await viewer.get(`/api/racks?plantId=${muc.id}`).expect(200)).body[0];
    await editor.post('/api/assets', { type: 'cluster', name: 'muc-hvcl-rack', plant_id: muc.id, rack_id: rack.id, rack_u: 40 }).expect(400);
    ids.cluster = await create({ type: 'cluster', name: 'muc-hvcl01', attributes: { kind: 'Azure Local (Azure Stack HCI)', storage_kind: 'Storage Spaces Direct (S2D)', management: 'Windows Admin Center' } });
    ids.cluster2 = await create({ type: 'cluster', name: 'muc-hvcl02' });
    ids.host1 = await create({ type: 'server', name: 'muc-hyp01', attributes: { hypervisor: 'Hyper-V', ram_gb: 192 } });
    ids.host2 = await create({ type: 'server', name: 'muc-hyp02', attributes: { hypervisor: 'Hyper-V', cluster: 'old free text' } });
    ids.san = await create({ type: 'storage', name: 'muc-san01', attributes: { kind: 'SAN' } });
    ids.vm = await create({ type: 'vm', name: 'MUCVMAPP07' });
  });

  it('hosts are members, the cluster uses storage, VMs run on it', async () => {
    await relate('host1', 'cluster', 'member_of').expect(201);
    await relate('host2', 'cluster', 'member_of').expect(201);
    await relate('cluster', 'san', 'uses_storage').expect(201);
    await relate('vm', 'cluster', 'runs_on').expect(201);
    const c = await detail('cluster');
    const names = (relation: string, direction: string) => c.relations.filter((r) => r.relation === relation && r.direction === direction).map((r) => r.other_name).sort();
    expect(names('member_of', 'in')).toEqual(['muc-hyp01', 'muc-hyp02']);
    expect(names('uses_storage', 'out')).toEqual(['muc-san01']);
    expect(names('runs_on', 'in')).toEqual(['MUCVMAPP07']);
    // the host sees its cluster
    expect((await detail('host1')).relations).toContainEqual(expect.objectContaining({ relation: 'member_of', direction: 'out', other_name: 'muc-hvcl01', other_type: 'cluster' }));
  });

  it('a host is a member of one cluster only; the relations only fit clusters', async () => {
    const res = await relate('host1', 'cluster2', 'member_of').expect(409);
    expect(res.body.error).toMatch(/already a member of the cluster muc-hvcl01/);
    await relate('host1', 'san', 'member_of').expect(400);
    await relate('cluster2', 'cluster', 'member_of').expect(400);
    await relate('host1', 'san', 'uses_storage').expect(400);
    // the same assignment twice
    await relate('host1', 'cluster', 'member_of').expect(409);
  });

  it('impact: a failing storage takes the cluster and its VMs down, a failing host does not', async () => {
    const storage = (await viewer.get(`/api/assets/${ids.san}/impact`).expect(200)).body as { affected: { name: string }[] };
    expect(storage.affected.map((a) => a.name)).toEqual(expect.arrayContaining(['muc-hvcl01', 'MUCVMAPP07']));
    const host = (await viewer.get(`/api/assets/${ids.host1}/impact`).expect(200)).body as { affected: { name: string }[] };
    expect(host.affected.map((a) => a.name)).not.toContain('muc-hvcl01');
    expect(host.affected.map((a) => a.name)).not.toContain('MUCVMAPP07');
  });

  it('the data center view takes the cluster object of the hosts (stretched across both sites)', async () => {
    const dc = (await viewer.get(`/api/datacenters?plantId=${muc.id}`).expect(200)).body[0] as { id: string };
    ids.hci = await create({ type: 'cluster', name: 'MUC-HCI01' });
    // the seeded hosts of MUC-CL01 (free text) in both sites become members of the cluster object
    const { rows: hosts } = await pool.query<{ id: string }>(`SELECT id FROM asset WHERE type = 'server' AND attributes->>'cluster' = 'MUC-CL01' AND rack_id IS NOT NULL`);
    expect(hosts.length).toBeGreaterThan(2);
    for (const h of hosts) await editor.post('/api/relations', { source_id: h.id, target_id: ids.hci, relation: 'member_of' }).expect(201);
    const d = (await viewer.get(`/api/datacenters/${dc.id}`).expect(200)).body as DatacenterDetail;
    expect(d.clusters.find((c) => c.name === 'MUC-HCI01')).toMatchObject({ stretched: true });
    expect(d.clusters.find((c) => c.name === 'MUC-CL01')).toBeUndefined();
  });

  it('removing a member keeps both devices', async () => {
    const rel = (await detail('host2')).relations.find((r) => r.relation === 'member_of')!;
    await editor.del(`/api/relations/${rel.id}`).expect(204);
    expect((await detail('cluster')).relations.filter((r) => r.relation === 'member_of').map((r) => r.other_name)).toEqual(['muc-hyp01']);
    expect((await detail('host2')).attributes).toMatchObject({ cluster: 'old free text' });
  });
});
