import { useEffect, useMemo, useState } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { App, Button, Card, Empty, Input, Segmented, Select, Space, Table, Tooltip, Typography } from 'antd';
import {
  ApartmentOutlined,
  ApiOutlined,
  CloudServerOutlined,
  DeploymentUnitOutlined,
  MonitorOutlined,
  QuestionCircleOutlined,
  SafetyCertificateOutlined,
  SaveOutlined,
  SearchOutlined,
  SyncOutlined,
} from '@ant-design/icons';
import { VM_CHIP_SLOTS, VM_GAPS, VM_PLATFORMS, type VmGap, type VmListItem, type VmListResponse, type VmSource } from '../../../shared/vms';
import { errorText, http } from '../lib/api';
import { fmtDateTime, fromNow } from '../lib/format';
import { useInvalidate, usePlants } from '../lib/queries';
import { useSession } from '../lib/session';
import { STATUS } from '../theme';
import { PageHeader } from '../components/PageHeader';
import { StatTile, TypeIcon } from '../components/Simple';
import { GapText, PlatformTag, PowerDot, SourceChip } from '../components/VmChips';

const PLATFORM_FILTER = [
  { value: '', label: 'All' },
  { value: 'VMware vSphere', label: 'VMware' },
  { value: 'Hyper-V', label: 'Hyper-V' },
  { value: 'HPE VM Essentials', label: 'HPE VME' },
  { value: 'Azure', label: 'Azure' },
  { value: 'Google Cloud', label: 'GCP' },
];

/** VM inventory: one entry per VM, merged from AD, Azure Arc / Azure, patch management and backup */
export function VirtualMachinesPage() {
  const { can } = useSession();
  const { message } = App.useApp();
  const navigate = useNavigate();
  const invalidate = useInvalidate();
  const [params, setParams] = useSearchParams();
  const plants = usePlants();
  const q = params.get('q') ?? '';
  const [search, setSearch] = useState(q);
  const plant = params.get('plant') ?? '';
  const platform = params.get('platform') ?? '';
  const gap = params.get('gap') ?? '';
  const set = (k: string, v: string) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace: true });
  };
  // search after a short pause, not on every key
  useEffect(() => {
    if (search === q) return;
    const t = setTimeout(() => set('q', search), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  // KPIs over the plant / platform / search filter, the gap filter only narrows the table
  const list = useQuery({
    queryKey: ['vms', { q, plant, platform }],
    queryFn: () => http.get<VmListResponse>('/api/vms', { q: q || undefined, plant: plant || undefined, platform: platform || undefined }),
    placeholderData: (prev) => prev,
  });
  const sources = useQuery({ queryKey: ['vm-sources'], queryFn: () => http.get<VmSource[]>('/api/vm-sources'), enabled: can('settings.manage') });
  const items = useMemo(() => {
    const all = list.data?.items ?? [];
    if (!gap) return all;
    if (gap === 'any') return all.filter((i) => i.gaps.length);
    return all.filter((i) => i.gaps.includes(gap as VmGap));
  }, [list.data, gap]);
  const counts = list.data?.counts;
  const lastSync = (sources.data ?? []).map((s) => s.last_run_at).filter(Boolean).sort().pop();

  const syncAll = async () => {
    const runnable = (sources.data ?? []).filter((s) => s.enabled && s.kind !== 'push');
    if (!runnable.length) return navigate('/vms/sources');
    const results = await Promise.allSettled(runnable.map((s) => http.post(`/api/vm-sources/${s.id}/run`)));
    const failed = results.filter((r) => r.status === 'rejected');
    if (failed.length) message.warning(`${runnable.length - failed.length} source(s) started – ${errorText((failed[0] as PromiseRejectedResult).reason)}`);
    else message.success(`Sync started for ${runnable.length} source(s) – the list updates in a moment`);
    setTimeout(invalidate, 4000);
    setTimeout(invalidate, 15000);
  };

  const tile = (key: string, icon: React.ReactNode, value: number | undefined, label: string, color: string) => (
    <StatTile icon={icon} value={value ?? '–'} label={label} color={color} active={gap === key} onClick={() => set('gap', gap === key ? '' : key)} />
  );
  const noSources = list.data && !list.data.active_categories.length;
  // the monitoring chip only once a monitoring source (Checkmk) delivers
  const monitored = !!list.data?.active_categories.includes('monitoring');
  const slots = VM_CHIP_SLOTS.filter((s) => s !== 'monitoring' || monitored);

  return (
    <div>
      <PageHeader
        title="Virtual machines"
        subtitle="One entry per VM – wherever it is found: Active Directory, Azure Arc, Azure, patch management, backup or monitoring. Merged by name; the plant comes from the first letters of the name."
        extra={
          <>
            {lastSync && (
              <Tooltip title={fmtDateTime(lastSync)}>
                <Typography.Text type="secondary" style={{ fontSize: 13.5 }}>
                  Last sync {fromNow(lastSync)}
                </Typography.Text>
              </Tooltip>
            )}
            {can('asset.edit') && (
              <Button size="large" icon={<ApiOutlined />} onClick={() => navigate('/vms/sources')}>
                {can('settings.manage') ? 'Sources & review' : 'Review'}
              </Button>
            )}
            {can('settings.manage') && (
              <Button size="large" type="primary" icon={<SyncOutlined />} onClick={syncAll}>
                Sync now
              </Button>
            )}
          </>
        }
      />
      <div className="tile-grid" style={{ marginBottom: 20 }}>
        <StatTile icon={<CloudServerOutlined />} value={counts?.all ?? '–'} label="Virtual machines" color="#2563eb" active={!gap} onClick={() => set('gap', '')} />
        {tile('arc_missing', <DeploymentUnitOutlined />, counts?.arc_missing ?? 0, 'Not in Azure Arc', '#0f6cbd')}
        {tile('backup_missing', <SaveOutlined />, counts?.backup_missing ?? 0, 'Not in backup', STATUS.bad)}
        {tile('patch_missing', <SafetyCertificateOutlined />, counts?.patch_missing ?? 0, 'No patch agent', STATUS.warn)}
        {monitored && tile('monitoring_missing', <MonitorOutlined />, counts?.monitoring_missing ?? 0, 'Not monitored', STATUS.warn)}
        {tile('gone', <ApartmentOutlined />, counts?.gone ?? 0, 'Gone? Stale only', STATUS.idle)}
        {can('asset.edit') ? (
          <StatTile icon={<QuestionCircleOutlined />} value={counts?.review ?? '–'} label="To review" color="#7c3aed" onClick={() => navigate('/vms/sources#review')} />
        ) : null}
      </div>
      <Card>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center', marginBottom: 14 }}>
          <Input
            size="large"
            allowClear
            prefix={<SearchOutlined className="muted" />}
            placeholder="Search name, host name, OS, IP…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            style={{ width: 320, maxWidth: '100%' }}
          />
          {(plants.data?.length ?? 0) > 1 && (
            <Select
              size="large"
              allowClear
              showSearch
              optionFilterProp="label"
              placeholder="All plants"
              value={plant || undefined}
              onChange={(v) => set('plant', v ?? '')}
              style={{ width: 210 }}
              options={(plants.data ?? []).map((p) => ({ value: p.id, label: `${p.code} – ${p.name}` }))}
            />
          )}
          <Select
            size="large"
            allowClear
            placeholder="Any gap"
            value={gap || undefined}
            onChange={(v) => set('gap', v ?? '')}
            style={{ width: 210 }}
            options={[{ value: 'any', label: 'With any gap' }, ...(Object.keys(VM_GAPS) as VmGap[]).map((g) => ({ value: g, label: VM_GAPS[g].label }))]}
          />
          <div style={{ flex: 1 }} />
          <Segmented size="large" value={platform} onChange={(v) => set('platform', String(v))} options={PLATFORM_FILTER} />
        </div>
        <Table<VmListItem>
          rowKey="id"
          loading={list.isLoading}
          dataSource={items}
          size="middle"
          pagination={items.length > 100 ? { pageSize: 100, showSizeChanger: true, pageSizeOptions: [50, 100, 250, 500] } : false}
          scroll={{ x: 1180 }}
          rowClassName={(r) => (r.gaps.includes('gone') ? 'muted-row' : '')}
          onRow={(r) => ({ onClick: () => navigate(`/assets/${r.id}`), style: { cursor: 'pointer' } })}
          locale={{
            emptyText: (
              <Empty
                image={Empty.PRESENTED_IMAGE_SIMPLE}
                description={
                  noSources ? (
                    <span>
                      No VM sources yet.{' '}
                      {can('settings.manage') ? <Link to="/vms/sources">Connect Active Directory, Azure Arc, patch management and backup</Link> : 'An administrator connects the sources.'}
                    </span>
                  ) : (
                    'No virtual machine matches.'
                  )
                }
              />
            ),
          }}
          columns={[
            {
              title: 'Virtual machine',
              key: 'name',
              sorter: (a, b) => a.name.localeCompare(b.name),
              render: (_, r) => (
                <div style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
                  <TypeIcon type="vm" />
                  <div style={{ minWidth: 0 }}>
                    <Link to={`/assets/${r.id}`} style={{ fontWeight: 650, fontSize: 15 }} onClick={(e) => e.stopPropagation()}>
                      {r.name}
                    </Link>
                    <div>
                      <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
                        {[r.os, r.fqdn].filter(Boolean).join(' · ') || '–'}
                      </Typography.Text>
                    </div>
                  </div>
                </div>
              ),
            },
            {
              title: 'Platform',
              key: 'platform',
              width: 160,
              sorter: (a, b) => (a.platform ?? '').localeCompare(b.platform ?? ''),
              render: (_, r) => <PlatformTag platform={r.platform} />,
              filters: VM_PLATFORMS.map((p) => ({ text: p, value: p })),
              onFilter: (v, r) => r.platform === v,
            },
            { title: 'Plant', key: 'plant', width: 80, sorter: (a, b) => (a.plant_code ?? '').localeCompare(b.plant_code ?? ''), render: (_, r) => <strong>{r.plant_code ?? '–'}</strong> },
            {
              title: (
                <Tooltip title="Green: found · orange: outdated / offline · red: missing · dashed: not expected. Azure VMs show “Azure”, all others “Arc”.">
                  Found in <QuestionCircleOutlined className="muted" />
                </Tooltip>
              ),
              key: 'chips',
              width: monitored ? 420 : 345,
              render: (_, r) => (
                <Space size={6}>
                  {slots.map((s) => (
                    <SourceChip key={s} chip={r.chips[s]} />
                  ))}
                </Space>
              ),
            },
            { title: 'Gap', key: 'gap', width: 190, sorter: (a, b) => b.gaps.length - a.gaps.length, render: (_, r) => <GapText gaps={r.gaps} /> },
            { title: 'State', key: 'power', width: 110, render: (_, r) => <PowerDot power={r.power} gone={r.gaps.includes('gone')} /> },
            {
              title: 'Last seen',
              key: 'seen',
              width: 150,
              sorter: (a, b) => (a.last_seen_at ?? '').localeCompare(b.last_seen_at ?? ''),
              render: (_, r) => (
                <Tooltip title={fmtDateTime(r.last_seen_at)}>
                  <span className="muted">{fromNow(r.last_seen_at)}</span>
                </Tooltip>
              ),
            },
          ]}
        />
        {!!items.length && (
          <div className="muted" style={{ marginTop: 12, fontSize: 13 }}>
            {items.length === (counts?.all ?? 0) ? `${items.length} virtual machines` : `Showing ${items.length} of ${counts?.all ?? 0} virtual machines`}
          </div>
        )}
      </Card>
    </div>
  );
}
