import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router';
import { Alert, App, Button, Card, Col, Drawer, Dropdown, Empty, Row, Space, Table, Tag, Tooltip, Typography } from 'antd';
import { ClockCircleOutlined, CodeOutlined, DisconnectOutlined, ExportOutlined, MoreOutlined, WarningFilled } from '@ant-design/icons';
import {
  normalizeVmName,
  VM_CATEGORIES,
  VM_CATEGORY_META,
  VM_CHIP_SLOTS,
  VM_SOURCE_KIND_META,
  type VmCategory,
  type VmChip,
  type VmChipSlot,
  type VmGap,
  type VmIdleSource,
  type VmObservation,
  type VmSourceKind,
} from '../../../shared/vms';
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
  idle_sources?: VmIdleSource[];
}

const HEALTH = {
  ok: { tag: 'success', label: 'Found', color: STATUS.ok },
  warn: { tag: 'warning', label: 'Check', color: STATUS.warn },
  bad: { tag: 'error', label: 'Problem', color: STATUS.bad },
} as const;
const GONE = { tag: 'error', label: 'Gone', color: STATUS.bad } as const;
const healthOf = (o: VmObservation) => (o.missing_since ? GONE : HEALTH[o.data.health ?? 'ok']);
const rank = (o: VmObservation) => (o.missing_since ? 3 : { ok: 0, warn: 1, bad: 2 }[o.data.health ?? 'ok']);

/** Everything one source reports about this device – normally one object, sometimes the source knows the VM twice */
interface SourceGroup {
  key: string;
  source_name: string;
  source_kind: VmSourceKind;
  category: VmCategory;
  /** best first: present and healthy before outdated, problems and gone */
  items: VmObservation[];
}

function groupBySource(obs: VmObservation[]): SourceGroup[] {
  const groups = new Map<string, SourceGroup>();
  for (const o of obs) {
    const key = `${o.source_id}:${o.category}`;
    const g = groups.get(key) ?? { key, source_name: o.source_name, source_kind: o.source_kind, category: o.category, items: [] };
    g.items.push(o);
    groups.set(key, g);
  }
  const list = [...groups.values()];
  for (const g of list) g.items.sort((x, y) => rank(x) - rank(y) || y.last_seen.localeCompare(x.last_seen));
  return list.sort((x, y) => VM_CATEGORIES.indexOf(x.category) - VM_CATEGORIES.indexOf(y.category) || x.source_name.localeCompare(y.source_name));
}

/** Why a source can know the same VM more than once */
const TWICE_HINT: Partial<Record<VmCategory, string>> = {
  backup: 'For example a Hyper-V replica or a host that is registered twice – both objects may be backed up. Compare the location.',
  patch: 'For example the agent was installed again – the old computer entry is still there.',
  ad: 'For example a computer object in two OUs.',
};

/** "Found in": what every source reports about this device, and where the sources disagree */
export function VmSourcesCard({ asset }: { asset: Asset }) {
  const { can } = useSession();
  const { message, modal } = App.useApp();
  const invalidate = useInvalidate();
  const [raw, setRaw] = useState<{ title: string; data: unknown } | null>(null);
  const q = useQuery({ queryKey: ['vm-sources-of', asset.id], queryFn: () => http.get<SourcesResponse>(`/api/vms/${asset.id}/sources`) });
  const obs = q.data?.observations ?? [];
  if (q.isLoading) return null;
  if (!obs.length && asset.type !== 'vm') return null;

  const isVm = asset.type === 'vm';
  const groups = groupBySource(obs);
  const chips = isVm ? q.data?.chips : undefined;
  const idle = isVm ? (q.data?.idle_sources ?? []) : [];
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
  const menuFor = (o: VmObservation): ReactNode => {
    const items = [
      ...(can('settings.manage') ? [{ key: 'raw', icon: <CodeOutlined />, label: 'Raw data (troubleshooting)' }] : []),
      ...(can('asset.edit') ? [{ key: 'unlink', icon: <DisconnectOutlined />, label: 'Does not belong to this device…', danger: true }] : []),
    ];
    if (!items.length) return null;
    return (
      <Dropdown trigger={['click']} menu={{ items, onClick: ({ key }) => (key === 'raw' ? showRaw(o) : unlink(o)) }}>
        <Button type="text" size="small" icon={<MoreOutlined />} aria-label="More" />
      </Dropdown>
    );
  };
  const asName = (o: VmObservation) => normalizeVmName(o.name).key !== normalizeVmName(asset.name).key || normalizeVmName(o.name).altered;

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
      {!obs.length && !missingSlots.length && !idle.length && <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No VM source reports this device yet." />}
      <Row gutter={[16, 16]}>
        {groups.map((g) => {
          const meta = VM_CATEGORY_META[g.category];
          const best = g.items[0];
          const h = healthOf(best);
          const several = g.items.length > 1;
          return (
            <Col key={g.key} xs={24} md={12} xl={6}>
              <Card
                size="small"
                style={{ height: '100%', borderTop: `3px solid ${meta.color}` }}
                title={
                  <Space size={10}>
                    <span className="stat-icon" style={{ width: 34, height: 34, fontSize: 17, borderRadius: 9, background: tintBg(meta.color), color: tintFg(meta.color) }}>
                      {VM_CATEGORY_ICONS[g.category]}
                    </span>
                    <span style={{ minWidth: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: 14.5, lineHeight: 1.2 }}>{meta.tool}</div>
                      <div className="muted" style={{ fontSize: 12, fontWeight: 400, whiteSpace: 'normal' }}>
                        {g.source_name}
                        {several ? ` · ${g.items.length} objects` : asName(best) ? ` · as “${best.name}”` : ''}
                      </div>
                    </span>
                  </Space>
                }
                extra={
                  <Space size={2}>
                    <Tag color={h.tag} style={{ marginInlineEnd: 0 }}>
                      {h.label}
                    </Tag>
                    {!several && menuFor(best)}
                  </Space>
                }
              >
                {!several ? (
                  <ObservationDetails o={best} />
                ) : (
                  <>
                    <div style={{ fontSize: 12.5, marginBottom: 6, color: tintFg(STATUS.warn) }}>
                      <WarningFilled /> <strong>This source knows the VM {g.items.length === 2 ? 'twice' : `${g.items.length} times`}.</strong>{' '}
                      <span className="muted">{TWICE_HINT[g.category] ?? 'Several objects of this source have this name.'}</span>
                    </div>
                    {g.items.map((o, i) => {
                      const oh = healthOf(o);
                      return (
                        <div key={o.id} style={{ marginTop: i ? 12 : 4, paddingTop: i ? 10 : 0, borderTop: i ? `2px solid var(--cmdb-border)` : undefined }}>
                          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                            <span style={{ fontWeight: 650, fontSize: 13 }}>
                              Object {i + 1}
                              {asName(o) ? <span className="muted" style={{ fontWeight: 400 }}>{` · as “${o.name}”`}</span> : null}
                            </span>
                            <Space size={2}>
                              <Tag color={oh.tag} style={{ marginInlineEnd: 0 }}>
                                {oh.label}
                              </Tag>
                              {menuFor(o)}
                            </Space>
                          </div>
                          <ObservationDetails o={o} />
                        </div>
                      );
                    })}
                  </>
                )}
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
                      {s === 'backup' ? 'Not needed? Set “Backup enabled” to No.' : s === 'patch' ? 'Not needed? Tick “Excluded from patch management”.' : s === 'monitoring' ? 'Not needed? Tick “Not monitored on purpose”.' : s === 'cloud' && chips![s].category === 'arc' ? 'Not needed? Tick “Not in Azure Arc on purpose”.' : null}
                    </div>
                  </div>
                </Space>
              </Card>
            </Col>
          );
        })}
        {idle.map((s) => (
          <Col key={s.id} xs={24} md={12} xl={6}>
            <IdleSourceCard source={s} canManage={can('settings.manage')} />
          </Col>
        ))}
      </Row>
      {groups.length > 0 && <CompareTable asset={asset} groups={groups} />}
      <Drawer open={!!raw} onClose={() => setRaw(null)} title={raw?.title} size={720}>
        <Alert type="info" showIcon style={{ marginBottom: 12 }} message="Exactly what the source returned the last time. Helpful when a field is not mapped as expected." />
        <pre style={{ fontSize: 12, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>{JSON.stringify(raw?.data, null, 2)}</pre>
      </Drawer>
    </div>
  );
}

/** Facts, health note, "seen" and the link into the tool – of one object */
function ObservationDetails({ o }: { o: VmObservation }) {
  const h = healthOf(o);
  return (
    <>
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
    </>
  );
}

/** A source that is set up but has not delivered anything yet – otherwise it would simply be missing here */
function IdleSourceCard({ source: s, canManage }: { source: VmIdleSource; canManage: boolean }) {
  const meta = VM_CATEGORY_META[s.category];
  const failed = s.last_status?.startsWith('Failed:');
  const status = s.last_status?.split('\n')[0] ?? null;
  return (
    <Card size="small" style={{ height: '100%', borderStyle: 'dashed', borderColor: failed ? STATUS.bad : STATUS.idle }}>
      <Space size={10} align="start">
        <span className="stat-icon" style={{ width: 34, height: 34, fontSize: 17, borderRadius: 9, background: tintBg(meta.color), color: tintFg(meta.color) }}>
          {VM_CATEGORY_ICONS[s.category]}
        </span>
        <div style={{ minWidth: 0 }}>
          <div style={{ fontWeight: 700 }}>{meta.tool}: no data yet</div>
          <div className="muted" style={{ fontSize: 12.5 }}>
            {s.name} · <ClockCircleOutlined /> {s.last_run_at ? `last run ${fromNow(s.last_run_at)}` : 'not run yet'}
          </div>
          <div style={{ fontSize: 13, marginTop: 4, wordBreak: 'break-word', color: failed ? tintFg(STATUS.bad) : undefined }}>
            {status ?? (s.last_run_at ? 'The source has not reported any VM so far.' : 'The source is set up but has not run yet.')}
          </div>
          {canManage && (
            <div style={{ fontSize: 12.5, marginTop: 6 }}>
              <Link to="/vms/sources">VMs → Sources & review</Link>
            </div>
          )}
        </div>
      </Space>
    </Card>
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
const sameName = (a: string, b: string) => normalizeVmName(a).key === normalizeVmName(b).key;

/** One value per source: what its objects report, each different value once */
function groupValue(g: SourceGroup, get: (o: VmObservation) => string | null | undefined, same: (a: string, b: string) => boolean): string | null {
  const out: string[] = [];
  for (const o of g.items) {
    const v = get(o);
    if (v && !out.some((x) => same(x, v))) out.push(v);
  }
  return out.length ? out.join(' · ') : null;
}

function CompareTable({ asset, groups }: { asset: Asset; groups: SourceGroup[] }) {
  const attrs = (asset.attributes ?? {}) as Record<string, unknown>;
  const per = (get: (o: VmObservation) => string | null | undefined, same: (a: string, b: string) => boolean) => groups.map((g) => groupValue(g, get, same));
  const cpuRam = (vcpu: unknown, ram: unknown) => (vcpu || ram ? `${vcpu ?? '–'} / ${ram ? `${ram} GB` : '–'}` : null);
  const rows = ([
    { field: 'Name', cmdb: asset.name, values: per((o) => o.name, sameName), same: sameName },
    { field: 'Platform', cmdb: (attrs.platform as string) ?? null, values: per((o) => o.data.platform, eq), same: eq },
    { field: 'Operating system', cmdb: asset.os, values: per((o) => o.data.os, osEq), same: osEq },
    { field: 'IP address', cmdb: asset.ip_address, values: per((o) => o.data.ip, eq), same: eq },
    { field: 'Host name (FQDN)', cmdb: asset.fqdn, values: per((o) => o.data.fqdn, eq), same: eq },
    { field: 'vCPU / RAM', cmdb: cpuRam(attrs.vcpu, attrs.ram_gb), values: per((o) => cpuRam(o.data.vcpu, o.data.ram_gb), eq), same: eq },
    {
      field: 'Last activity',
      cmdb: null,
      // the newest sign of life of the source
      values: groups.map((g) => {
        const newest = g.items.map((o) => o.data.last_activity).filter((v): v is string => !!v).sort().pop();
        return newest ? fromNow(newest) : null;
      }),
      same: () => true,
    },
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
        scroll={{ x: 300 + groups.length * 200 }}
        dataSource={rows}
        columns={[
          { title: 'Field', dataIndex: 'field', width: 170, fixed: 'left', render: (v: string) => <strong>{v}</strong> },
          { title: 'CMDB', key: 'cmdb', render: (_, r) => (r.cmdb ? r.cmdb : <span className="muted">–</span>) },
          ...groups.map((g, i) => ({
            title: (
              <span style={{ color: tintFg(VM_CATEGORY_META[g.category].color) }}>
                {VM_CATEGORY_ICONS[g.category]} {g.source_name}
                {g.items.length > 1 && <span className="muted" style={{ fontWeight: 400 }}>{` · ${g.items.length} objects`}</span>}
              </span>
            ),
            key: g.key,
            render: (_: unknown, r: Row) => cell(r.values[i], r),
          })),
        ]}
      />
    </Card>
  );
}
