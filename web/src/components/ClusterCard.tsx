import { useEffect, useState } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { App, Button, Card, Modal, Select, Space, Spin, Typography } from 'antd';
import { DeleteOutlined, PlusOutlined } from '@ant-design/icons';
import type { AssetDetail, AssetRelation, AssetStatus, AssetType, RelationType } from '../../../shared/model';

interface AssetOption {
  id: string;
  name: string;
  type: AssetType;
  status: AssetStatus;
  ip_address: string | null;
  plant_code: string | null;
}
import { errorText, http } from '../lib/api';
import { useInvalidate } from '../lib/queries';
import { useSession } from '../lib/session';
import { StatusDot, TypeIcon } from './Simple';
import { AssetTypeTag } from './Tags';

/** What can be added to a cluster from its page */
const GROUPS = {
  hosts: { title: 'Hosts', add: 'Add hosts', relation: 'member_of', direction: 'in', type: 'server', empty: 'No hosts assigned yet' },
  storage: { title: 'Storage', add: 'Add storage', relation: 'uses_storage', direction: 'out', type: 'storage', empty: 'No storage assigned yet' },
} as const satisfies Record<string, { title: string; add: string; relation: RelationType; direction: 'in' | 'out'; type: AssetType; empty: string }>;
type GroupKey = keyof typeof GROUPS;

/** Cluster page: its hosts, its storage and the VMs that run on it */
export function ClusterCard({ asset }: { asset: AssetDetail }) {
  const { can } = useSession();
  const { message, modal } = App.useApp();
  const invalidate = useInvalidate();
  const [adding, setAdding] = useState<GroupKey | null>(null);
  const of = (relation: RelationType, direction: 'in' | 'out') => asset.relations.filter((r) => r.relation === relation && r.direction === direction);
  const hosts = of('member_of', 'in');
  const storage = of('uses_storage', 'out');
  const vms = of('runs_on', 'in');
  const [allVms, setAllVms] = useState(false);
  const editable = can('asset.write');

  const remove = (r: AssetRelation, what: string) =>
    modal.confirm({
      title: `Remove ${r.other_name} from ${asset.name}?`,
      content: `Only the assignment as ${what} is removed – the device itself stays.`,
      okText: 'Remove',
      onOk: async () => {
        try {
          await http.del(`/api/relations/${r.id}`);
          await invalidate();
        } catch (e) {
          message.error(errorText(e));
        }
      },
    });

  const list = (items: AssetRelation[], what: string, empty: string, limit?: number) =>
    !items.length ? (
      <Typography.Text type="secondary">{empty}</Typography.Text>
    ) : (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {items.slice(0, limit).map((r) => (
          <div key={r.id} style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <TypeIcon type={r.other_type} />
            <Link to={`/assets/${r.other_id}`} style={{ fontWeight: 600, flex: 1, minWidth: 0 }}>
              {r.other_name}
            </Link>
            <StatusDot status={r.other_status} />
            {editable && <Button type="text" size="small" danger icon={<DeleteOutlined />} aria-label={`Remove ${r.other_name}`} onClick={() => remove(r, what)} />}
          </div>
        ))}
      </div>
    );

  const section = (title: string, count: number, body: React.ReactNode, action?: React.ReactNode) => (
    <div style={{ marginBottom: 16 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <Typography.Text strong>
          {title} <span className="muted">({count})</span>
        </Typography.Text>
        {action}
      </div>
      {body}
    </div>
  );

  return (
    <Card title="Cluster" extra={<Typography.Text type="secondary">{`${hosts.length} host(s) · ${storage.length} storage · ${vms.length} VM(s)`}</Typography.Text>}>
      {(Object.keys(GROUPS) as GroupKey[]).map((k) => {
        const g = GROUPS[k];
        const items = k === 'hosts' ? hosts : storage;
        return (
          <div key={k}>
            {section(
              g.title,
              items.length,
              list(items, k === 'hosts' ? 'host' : 'storage', g.empty),
              editable && (
                <Button size="small" icon={<PlusOutlined />} onClick={() => setAdding(k)}>
                  {g.add}
                </Button>
              ),
            )}
          </div>
        );
      })}
      {section(
        'Virtual machines',
        vms.length,
        <>
          {list(vms, 'VM', 'No VM runs on this cluster yet – link a VM with “Runs on” this cluster', allVms ? undefined : 8)}
          {vms.length > 8 && (
            <Button type="link" style={{ paddingInline: 0 }} onClick={() => setAllVms((v) => !v)}>
              {allVms ? 'Show less' : `Show all ${vms.length}`}
            </Button>
          )}
        </>,
      )}
      <AddMembersModal cluster={asset} group={adding} existing={adding === 'hosts' ? hosts : storage} onClose={() => setAdding(null)} />
    </Card>
  );
}

function AddMembersModal({ cluster, group, existing, onClose }: { cluster: AssetDetail; group: GroupKey | null; existing: AssetRelation[]; onClose: () => void }) {
  const { message } = App.useApp();
  const invalidate = useInvalidate();
  const [selected, setSelected] = useState<string[]>([]);
  const [search, setSearch] = useState('');
  const [debounced, setDebounced] = useState('');
  const [saving, setSaving] = useState(false);
  const g = group ? GROUPS[group] : null;

  useEffect(() => {
    setSelected([]);
    setSearch('');
  }, [group]);
  useEffect(() => {
    const t = setTimeout(() => setDebounced(search), 250);
    return () => clearTimeout(t);
  }, [search]);

  const options = useQuery({
    // hosts and storage of the plant of the cluster
    queryKey: ['asset-options', debounced, g?.type, cluster.plant_id, 'cluster-members'],
    queryFn: () => http.get<AssetOption[]>('/api/assets/options', { q: debounced || undefined, type: g!.type, plantId: cluster.plant_id ?? undefined, sort: 'name' }),
    enabled: !!g,
  });
  const already = new Set(existing.map((r) => r.other_id));

  const submit = async () => {
    if (!g || !selected.length) return onClose();
    setSaving(true);
    const failed: string[] = [];
    for (const id of selected) {
      const body = g.direction === 'in' ? { source_id: id, target_id: cluster.id, relation: g.relation } : { source_id: cluster.id, target_id: id, relation: g.relation };
      try {
        await http.post('/api/relations', body);
      } catch (e) {
        failed.push(errorText(e));
      }
    }
    setSaving(false);
    await invalidate();
    if (failed.length) message.error(failed.join(' · '), 8);
    else message.success(`${selected.length} added to ${cluster.name}`);
    onClose();
  };

  return (
    <Modal open={!!g} title={g ? `${g.add} – ${cluster.name}` : ''} onCancel={onClose} onOk={submit} okText="Add" confirmLoading={saving} okButtonProps={{ disabled: !selected.length }} destroyOnHidden>
      {g && (
        <>
          <Select
            mode="multiple"
            showSearch
            filterOption={false}
            onSearch={setSearch}
            value={selected}
            onChange={setSelected}
            style={{ width: '100%' }}
            placeholder={`Search ${g.type === 'server' ? 'servers' : 'storage'} by name or IP…`}
            notFoundContent={options.isFetching ? <Spin size="small" /> : 'Nothing found'}
            options={(options.data ?? [])
              .filter((o) => !already.has(o.id))
              .map((o) => ({
                value: o.id,
                label: (
                  <Space size={6}>
                    <AssetTypeTag type={o.type} short />
                    <strong>{o.name}</strong>
                    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                      {[o.plant_code, o.ip_address].filter(Boolean).join(' · ')}
                    </Typography.Text>
                  </Space>
                ),
              }))}
          />
          <Typography.Paragraph type="secondary" style={{ marginTop: 10, marginBottom: 0 }}>
            {group === 'hosts'
              ? 'A host is a member of one cluster. Its page then shows the cluster instead of the free-text field.'
              : 'Storage the cluster uses (SAN, NAS). If it fails, the impact analysis shows the cluster and its VMs as affected.'}
          </Typography.Paragraph>
        </>
      )}
    </Modal>
  );
}
