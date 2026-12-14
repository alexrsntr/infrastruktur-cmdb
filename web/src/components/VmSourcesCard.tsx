import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Alert, App, Button, Card, Col, Drawer, Dropdown, Empty, Row, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { CodeOutlined, DisconnectOutlined, ExportOutlined, MoreOutlined, WarningFilled } from '@ant-design/icons';
import { normalizeVmName, VM_CATEGORY_META, VM_CHIP_SLOTS, VM_SOURCE_KIND_META, type VmChip, type VmChipSlot, type VmGap, type VmObservation } from '../../../shared/vms';
import type { Asset } from '../../../shared/model';
import { errorText, http } from '../lib/api';
import { fmtDate, fmtDateTime, fromNow } from '../lib/format';
import { useInvalidate } from '../lib/queries';
import { useSession } from '../lib/session';
import { tintBg, tintFg } from '../lib/palette';
import { STATUS } from '../theme';
import { SectionHead } from './PageParts';
import { GapText, VM_CATEGORY_ICONS } from './VmChips';

interface SourcesResponse {
  observations: VmObservation[];
  chips: Record<VmChipSlot, VmChip>;
  gaps: VmGap[];
}

const HEALTH = {
  ok: { tag: 'success', label: 'Found', color: STATUS.ok },
  warn: { tag: 'warning', label: 'Check', color: STATUS.warn },
  bad: { tag: 'error', label: 'Problem', color: STATUS.bad },
} as const;

/** "Found in": what every source reports about this device, and where the sources disagree */
export function VmSourcesCard({ asset }: { asset: Asset }) {
  const { can } = useSession();
  const { message, modal } = App.useApp();
  const invalidate = useInvalidate();
  const [raw, setRaw] = useState<{ title: string; data: unknown } | null>(null);
  const q = useQuery({ queryKey: ['vm-sources-of', asset.id], queryFn: () => http.get<SourcesResponse>(`/api/vms/${asset.id}/sources`) });
  const ORDER = ['ad', 'arc', 'azure', 'patch', 'backup', 'other'];
  const obs = [...(q.data?.observations ?? [])].sort((x, y) => ORDER.indexOf(x.category) - ORDER.indexOf(y.category) || x.source_name.localeCompare(y.source_name));
  if (q.isLoading) return null;
  if (!obs.length && asset.type !== 'vm') return null;

  const isVm = asset.type === 'vm';
  const chips = isVm ? q.data?.chips : undefined;
  const missingSlots = chips ? VM_CHIP_SLOTS.filter((s) => chips[s].state === 'missing' && !obs.some((o) => o.category === chips[s].category && !o.missing_since)) : [];
  const expectedSlots = chips ? VM_CHIP_SLOTS.filter((s) => chips[s].state !== 'na') : [];
  const foundSlots = chips ? VM_CHIP_SLOTS.filter((s) => chips[s].state === 'ok' || chips[s].state === 'warn') : [];
  const firstSeen = obs.map((o) => o.first_seen).sort()[0];

  const showRaw = async (o: VmObservation) => {
    try {
      const r = await http.get<{ raw: unknown }>(`/api/vm-observations/${o.id}/raw`);
      setRaw({ title: `${o.source_name} – ${o.name}`, data: r.raw });
    } catch (e) {
      message.error(errorText(e));
    }
  };
  const unlink = (o: VmObservation) =>
    modal.confirm({
      title: `Unlink ${o.name} (${o.source_name})?`,
      content: 'The finding does not belong to this device. It goes to "To review" and is never linked automatically again.',
      okText: 'Unlink',
      onOk: async () => {
        try {
          await http.post(`/api/vm-observations/${o.id}/unlink`);
          message.success('Unlinked – see "To review"');
          invalidate();
        } catch (e) {
          message.error(errorText(e));
        }
      },
    });

  return (
    <div style={{ marginBottom: 22 }}>
      <SectionHead
        title={
          <span>
            {!obs.length ? 'Not found in any VM source' : isVm ? `Found in ${foundSlots.length} of ${Math.max(expectedSlots.length, foundSlots.length)} sources` : `Found in ${new Set(obs.map((o) => o.category)).size} VM inventory source(s)`}
            {firstSeen && (
              <Typography.Text type="secondary" style={{ fontSize: 14, fontWeight: 400 }}>
                {' '}
                · merged by name · first seen {fmtDate(firstSeen)}
              </Typography.Text>
            )}
          </span>
        }
        extra={isVm && q.data?.gaps.length ? <GapText gaps={q.data.gaps} inline /> : undefined}
      />
      {!obs.length && !missingSlots.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No VM source reports this device yet." />}
      <Row gutter={[16, 16]}>
        {obs.map((o) => {
          const meta = VM_CATEGORY_META[o.category];
          const h = o.missing_since ? { tag: 'error', label: 'Gone', color: STATUS.bad } : HEALTH[o.data.health ?? 'ok'];
          const menu = [
            ...(can('settings.manage') ? [{ key: 'raw', icon: <CodeOutlined />, label: 'Raw data (troubleshooting)' }] : []),
            ...(can('asset.edit') ? [{ key: 'unlink', icon: <DisconnectOutlined />, label: 'Does not belong to this device…', danger: true }] : []),
          ];
          return (
            <Col key={o.id} xs={24} md={12} xl={6}>
              <Card
                size="small"
                style={{ height: '100%', borderTop: `3px solid ${meta.color}` }}
                title={
                  <Space size={10}>
                    <span className="stat-icon" style={{ width: 34, height: 34, fontSize: 17, borderRadius: 9, background: tintBg(meta.color), color: tintFg(meta.color) }}>
                      {VM_CATEGORY_ICONS[o.category]}
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 14.5, lineHeight: 1.2 }}>{meta.tool}</div>
                      <div className="muted" style={{ fontSize: 12, fontWeight: 400, whiteSpace: 'normal' }}>
                        {o.source_name}
                        {normalizeVmName(o.name).key !== normalizeVmName(asset.name).key || normalizeVmName(o.name).altered ? ` · as “${o.name}”` : ''}
                      </div>
                    </span>
                  </Space>
                }
                extra={
                  <Space size={2}>
                    <Tag color={h.tag} style={{ marginInlineEnd: 0 }}>
                      {h.label}
                    </Tag>
                    {menu.length > 0 && (
                      <Dropdown trigger={['click']} menu={{ items: menu, onClick: ({ key }) => (key === 'raw' ? showRaw(o) : unlink(o)) }}>
                        <Button type="text" size="small" icon={<MoreOutlined />} aria-label="More" />
                      </Dropdown>
                    )}
                  </Space>
                }
              >
                {(o.data.facts ?? []).map(([k, v], i) => (
                  <div key={`${i}-${k}`} style={{ display: 'flex', justifyContent: 'space-between', gap: 12, padding: '5px 0', borderBottom: '1px solid var(--cmdb-border)' }}>
                    <span className="muted" style={{ fontSize: 13, flex: 'none' }}>
                      {k}
                    </span>
                    <span style={{ fontSize: 13.5, textAlign: 'right', fontWeight: 550, wordBreak: 'break-word' }}>{v}</span>
                  </div>
                ))}
                {(o.data.health_note || o.missing_since) && (
                  <div style={{ marginTop: 8, color: tintFg(h.color), fontWeight: 600, fontSize: 13 }}>
                    <WarningFilled /> {o.missing_since ? `No longer reported since ${fmtDate(o.missing_since)}` : o.data.health_note}
                  </div>
                )}
                <div style={{ display: 'flex', justifyContent: 'space-between', marginTop: 10, fontSize: 12.5, gap: 8 }}>
                  <Tooltip title={`${VM_SOURCE_KIND_META[o.source_kind].label} · ${fmtDateTime(o.last_seen)}`}>
                    <span className="muted">Seen {fromNow(o.last_seen)}</span>
                  </Tooltip>
                  {o.data.url && (
                    <a href={o.data.url} target="_blank" rel="noopener noreferrer">
                      Open <ExportOutlined />
                    </a>
                  )}
                </div>
              </Card>
            </Col>
          );
        })}
        {missingSlots.map((s) => {
          const meta = VM_CATEGORY_META[chips![s].category];
          return (
            <Col key={s} xs={24} md={12} xl={6}>
              <Card size="small" style={{ height: '100%', borderStyle: 'dashed', borderColor: STATUS.bad, background: tintBg(STATUS.bad) }}>
                <Space size={10} align="start">
                  <span className="stat-icon" style={{ width: 34, height: 34, fontSize: 17, borderRadius: 9, background: 'var(--cmdb-surface)', color: tintFg(STATUS.bad) }}>
                    {VM_CATEGORY_ICONS[chips![s].category]}
                  </span>
                  <div>
                    <div style={{ fontWeight: 700 }}>Not in {meta.tool}</div>
                    <div style={{ fontSize: 13 }}>{chips![s].note ?? 'Not found'}</div>
                    <div className="muted" style={{ fontSize: 12.5, marginTop: 4 }}>
                      {s === 'backup' ? 'Not needed? Set “Backup enabled” to No.' : s === 'patch' ? 'Not needed? Tick “Excluded from patch management”.' : s === 'cloud' && chips![s].category === 'arc' ? 'Not needed? Tick “Not in Azure Arc on purpose”.' : null}
                    </div>
                  </div>
                </Space>
              </Card>
            </Col>
          );
        })}
      </Row>
      {obs.length > 0 && <CompareTable asset={asset} obs={obs} />}
      <Drawer open={!!raw} onClose={() => setRaw(null)} title={raw?.title} size={720}>
        <Alert type="info" showIcon style={{ marginBottom: 12 }} message="Exactly what the source returned the last time. Helpful when a field is not mapped as expected." />
        <pre style={{ fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{JSON.stringify(raw?.data, null, 2)}</pre>
      </Drawer>
    </div>
  );
}

type Row = { field: string; cmdb: string | null; values: (string | null)[]; same: (a: string, b: string) => boolean };

const eq = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
/** "Windows Server 2022" and "Windows Server 2022 Datacenter" agree */
const osEq = (a: string, b: string) => {
  const x = a.toLowerCase().replace(/microsoft|\(r\)|®/g, '').replace(/\s+/g, ' ').trim();
  const y = b.toLowerCase().replace(/microsoft|\(r\)|®/g, '').replace(/\s+/g, ' ').trim();
  return x.includes(y) || y.includes(x);
};

function CompareTable({ asset, obs }: { asset: Asset; obs: VmObservation[] }) {
  const attrs = (asset.attributes ?? {}) as Record<string, unknown>;
  const rows = ([
    { field: 'Name', cmdb: asset.name, values: obs.map((o) => o.name), same: (a: string, b: string) => normalizeVmName(a).key === normalizeVmName(b).key },
    { field: 'Platform', cmdb: (attrs.platform as string) ?? null, values: obs.map((o) => o.data.platform ?? null), same: eq },
    { field: 'Operating system', cmdb: asset.os, values: obs.map((o) => o.data.os ?? null), same: osEq },
    { field: 'IP address', cmdb: asset.ip_address, values: obs.map((o) => o.data.ip ?? null), same: eq },
    { field: 'Host name (FQDN)', cmdb: asset.fqdn, values: obs.map((o) => o.data.fqdn ?? null), same: eq },
    {
      field: 'vCPU / RAM',
      cmdb: attrs.vcpu || attrs.ram_gb ? `${attrs.vcpu ?? '–'} / ${attrs.ram_gb ? `${attrs.ram_gb} GB` : '–'}` : null,
      values: obs.map((o) => (o.data.vcpu || o.data.ram_gb ? `${o.data.vcpu ?? '–'} / ${o.data.ram_gb ? `${o.data.ram_gb} GB` : '–'}` : null)),
      same: eq,
    },
    { field: 'Last activity', cmdb: null, values: obs.map((o) => (o.data.last_activity ? fromNow(o.data.last_activity) : null)), same: () => true },
  ] as Row[]).filter((r) => r.cmdb || r.values.some(Boolean));

  const cell = (v: string | null, r: Row) => {
    if (!v) return <span className="muted">–</span>;
    const others = [r.cmdb, ...r.values].filter((x): x is string => !!x);
    const differs = r.cmdb ? !r.same(r.cmdb, v) : others.some((x) => !r.same(x, v));
    if (!differs) return v;
    return (
      <Tooltip title="Differs from the CMDB / the other sources">
        <span style={{ background: tintBg(STATUS.warn), color: tintFg(STATUS.warn), padding: '2px 8px', borderRadius: 6, fontWeight: 600 }}>
          <WarningFilled /> {v}
        </span>
      </Tooltip>
    );
  };

  return (
    <Card
      title="Compare sources"
      style={{ marginTop: 16 }}
      extra={
        <Typography.Text type="secondary" style={{ fontSize: 13 }}>
          The CMDB keeps its own values – empty fields are filled from the sources, differences are only highlighted
        </Typography.Text>
      }
    >
      <Table<Row>
        rowKey="field"
        pagination={false}
        size="middle"
        scroll={{ x: 300 + obs.length * 200 }}
        dataSource={rows}
        columns={[
          { title: 'Field', dataIndex: 'field', width: 170, fixed: 'left', render: (v: string) => <strong>{v}</strong> },
          { title: 'CMDB', key: 'cmdb', render: (_, r) => (r.cmdb ? r.cmdb : <span className="muted">–</span>) },
          ...obs.map((o, i) => ({
            title: (
              <span style={{ color: tintFg(VM_CATEGORY_META[o.category].color) }}>
                {VM_CATEGORY_ICONS[o.category]} {o.source_name}
              </span>
            ),
            key: o.id,
            render: (_: unknown, r: Row) => cell(r.values[i], r),
          })),
        ]}
      />
    </Card>
  );
}
