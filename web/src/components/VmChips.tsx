// Small building blocks of the VM inventory: source chips, platform tag, power state, gap text.
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Card, Tag, Tooltip } from 'antd';
import { ApartmentOutlined, CheckCircleFilled, ClockCircleFilled, CloseCircleFilled, CloudOutlined, DeploymentUnitOutlined, MonitorOutlined, QuestionCircleOutlined, SafetyCertificateOutlined, SaveOutlined, WarningFilled } from '@ant-design/icons';
import { VM_CATEGORY_META, VM_GAPS, type VmCategory, type VmChip, type VmChipState, type VmGap, type VmListResponse } from '../../../shared/vms';
import { http } from '../lib/api';
import { STATUS } from '../theme';
import { tintBg, tintFg } from '../lib/palette';

export const VM_CATEGORY_ICONS: Record<VmCategory, React.ReactNode> = {
  ad: <ApartmentOutlined />,
  arc: <DeploymentUnitOutlined />,
  azure: <CloudOutlined />,
  patch: <SafetyCertificateOutlined />,
  backup: <SaveOutlined />,
  monitoring: <MonitorOutlined />,
  other: <QuestionCircleOutlined />,
};

const STATE: Record<VmChipState, { color: string; icon: React.ReactNode; word: string }> = {
  ok: { color: STATUS.ok, icon: <CheckCircleFilled />, word: 'found' },
  warn: { color: STATUS.warn, icon: <ClockCircleFilled />, word: 'found, but outdated / offline' },
  missing: { color: STATUS.bad, icon: <CloseCircleFilled />, word: 'missing' },
  na: { color: STATUS.idle, icon: null, word: 'not expected' },
};

/** Coloured pill per source: green found · orange outdated · red missing · dashed not expected */
export function SourceChip({ chip }: { chip: VmChip }) {
  const m = STATE[chip.state];
  const na = chip.state === 'na';
  const meta = VM_CATEGORY_META[chip.category];
  return (
    <Tooltip title={`${meta.tool}: ${chip.note ?? m.word}`}>
      <span
        className="vm-chip"
        aria-label={`${meta.tool}: ${chip.note ?? m.word}`}
        style={{
          background: na ? 'transparent' : tintBg(m.color),
          color: na ? 'var(--cmdb-muted)' : tintFg(m.color),
          border: na ? '1px dashed var(--cmdb-border)' : chip.state === 'missing' ? `1px solid ${m.color}` : '1px solid transparent',
          opacity: na ? 0.75 : 1,
        }}
      >
        {m.icon}
        {meta.label}
      </span>
    </Tooltip>
  );
}

const PLATFORM_COLOR: Record<string, string> = {
  'VMware vSphere': 'geekblue',
  'Hyper-V': 'cyan',
  'HPE VM Essentials': 'green',
  Azure: 'blue',
  'Google Cloud': 'gold',
};

export function PlatformTag({ platform }: { platform: string | null | undefined }) {
  if (!platform) return <span className="muted">–</span>;
  return <Tag color={PLATFORM_COLOR[platform] ?? 'default'}>{platform}</Tag>;
}

export function PowerDot({ power, gone }: { power: 'on' | 'off' | null; gone?: boolean }) {
  const c = gone ? STATUS.warn : power === 'on' ? STATUS.ok : power === 'off' ? STATUS.idle : STATUS.idle;
  const label = gone ? 'Not seen' : power === 'on' ? 'Online' : power === 'off' ? 'Offline' : 'Unknown';
  return (
    <span className="status-dot" style={{ ['--dot' as string]: c }}>
      {label}
    </span>
  );
}

const GAP_COLOR = { bad: STATUS.bad, warn: STATUS.warn, idle: STATUS.idle } as const;

export function GapText({ gaps, inline }: { gaps: VmGap[]; inline?: boolean }) {
  if (!gaps.length) return <span className="muted">–</span>;
  return (
    <div style={inline ? { display: 'flex', flexWrap: 'wrap', gap: '4px 16px' } : { display: 'grid', gap: 2 }}>
      {gaps.map((g) => (
        <span key={g} style={{ color: tintFg(GAP_COLOR[VM_GAPS[g].severity]), fontWeight: 600, whiteSpace: 'nowrap' }}>
          <WarningFilled /> {VM_GAPS[g].label}
        </span>
      ))}
    </div>
  );
}


/** Dashboard: what the VM inventory found missing (only when VM sources exist) */
export function VmAttentionCard() {
  const q = useQuery({ queryKey: ['vms', 'summary'], queryFn: () => http.get<VmListResponse>('/api/vms', { summary: true }), staleTime: 60_000 });
  const c = q.data?.counts;
  if (!q.data?.active_categories.length || !c) return null;
  const rows: [string, number, string, string][] = (
    [
      ['backup_missing', c.backup_missing ?? 0, 'VMs not in backup', STATUS.bad],
      ['arc_missing', c.arc_missing ?? 0, 'VMs not in Azure Arc', STATUS.warn],
      ['patch_missing', c.patch_missing ?? 0, 'VMs without patch agent', STATUS.warn],
      ['monitoring_missing', c.monitoring_missing ?? 0, 'VMs not monitored', STATUS.warn],
      ['gone', c.gone ?? 0, 'VMs probably deleted (stale entries only)', STATUS.idle],
    ] as [string, number, string, string][]
  ).filter(([, n]) => n > 0);
  return (
    <Card title="VM inventory" extra={<Link to="/vms">All VMs</Link>}>
      {!rows.length && !c.review ? (
        <span className="muted">Every VM is where it should be.</span>
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {rows.map(([gap, n, label, color]) => (
            <Link key={gap} to={`/vms?gap=${gap}`} style={{ display: 'flex', gap: 10, alignItems: 'center', color: 'inherit' }}>
              <span style={{ minWidth: 34, textAlign: 'center', fontWeight: 700, borderRadius: 8, padding: '2px 8px', background: tintBg(color), color: tintFg(color) }}>{n}</span>
              <span>{label}</span>
            </Link>
          ))}
          {!!c.review && (
            <Link to="/vms/sources#review" style={{ display: 'flex', gap: 10, alignItems: 'center', color: 'inherit' }}>
              <span style={{ minWidth: 34, textAlign: 'center', fontWeight: 700, borderRadius: 8, padding: '2px 8px', background: tintBg('#7c3aed'), color: tintFg('#7c3aed') }}>{c.review}</span>
              <span>findings to review</span>
            </Link>
          )}
        </div>
      )}
    </Card>
  );
}
