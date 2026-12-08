import { useMemo } from 'react';
import { Link } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import { Skeleton, Tag, Tooltip } from 'antd';
import { BlockOutlined } from '@ant-design/icons';
import dayjs from 'dayjs';
import { LICENSE_STATE_META, LICENSE_WARN_DAYS, licenseAttention, type Application } from '../../../shared/applications';
import { ATTENTION_KINDS, ATTENTION_META, type AttentionData, type AttentionItem, type AttentionKind } from '../../../shared/model';
import { http } from '../lib/api';
import { daysUntil, fmtDate, fromNow } from '../lib/format';
import { useApplications } from '../lib/queries';
import { TypeIcon } from './Simple';

export const useAttention = (plantId?: string, limit = 6) =>
  useQuery({ queryKey: ['attention', plantId ?? '', limit], queryFn: () => http.get<AttentionData>('/api/attention', { plantId, limit }) });

/** Link to the device list filtered by one or all "Needs attention" reasons */
export function attentionLink(kinds: AttentionKind[] = [...ATTENTION_KINDS], plantId?: string): string {
  const q = new URLSearchParams({ attention: kinds.join(',') });
  if (plantId) q.set('plantId', plantId);
  return `/inventory?${q.toString()}`;
}

function reason(item: AttentionItem, kind: AttentionKind): string {
  const when = (date: string | null, past: string, future: string) => {
    const d = daysUntil(date);
    return d !== null && d < 0 ? `${past} ${fmtDate(date)}` : `${future} ${fmtDate(date)}`;
  };
  switch (kind) {
    case 'warranty_expiring':
    case 'warranty_expired':
      return when(item.warranty_end, 'Warranty ended', 'Warranty ends');
    case 'support_ending':
    case 'support_ended':
      return when(item.support_end, 'Support ended', 'Support ends');
    case 'eol':
      return when(item.end_of_life, 'End of life since', 'End of life');
    case 'not_seen':
      return `Last seen ${fromNow(item.last_seen_at)}`;
  }
}

/** Counts per reason as clickable tags plus the most urgent devices */
export function AttentionList({ plantId, limit = 6 }: { plantId?: string; limit?: number }) {
  const { data, isLoading } = useAttention(plantId, limit);
  if (isLoading || !data) return <Skeleton active paragraph={{ rows: 3 }} />;
  if (!data.total) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {ATTENTION_KINDS.filter((k) => data.counts[k]).map((k) => (
          <Tooltip key={k} title={ATTENTION_META[k].description}>
            <Link to={attentionLink([k], plantId)}>
              <Tag color={ATTENTION_META[k].color} style={{ cursor: 'pointer', marginInlineEnd: 0 }}>
                {ATTENTION_META[k].label}: {data.counts[k]}
              </Tag>
            </Link>
          </Tooltip>
        ))}
      </div>
      {data.items.map((item) => (
        <div key={item.id} style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <TypeIcon type={item.type} />
          <div style={{ minWidth: 0, flex: 1 }}>
            <Link to={`/assets/${item.id}`} style={{ fontWeight: 600 }}>
              {item.name}
            </Link>
            <div className="muted" style={{ fontSize: 13.5 }}>
              {[...new Set(item.kinds.map((k) => reason(item, k)))].join(' · ')}
              {item.plant_code ? ` · ${item.plant_code}` : ''}
            </div>
          </div>
        </div>
      ))}
      {data.total > data.items.length && (
        <Link to={attentionLink(undefined, plantId)} style={{ fontSize: 13.5 }}>
          Show all {data.total} devices
        </Link>
      )}
    </div>
  );
}

type LicenseReason = 'expiring' | 'expired';
const LICENSE_REASONS: LicenseReason[] = ['expiring', 'expired'];
const LICENSE_REASON_HINT: Record<LicenseReason, string> = {
  expiring: `The license of the application ends within ${LICENSE_WARN_DAYS} days`,
  expired: 'The license of the application has ended',
};

/** Applications whose license ends within LICENSE_WARN_DAYS or has ended (retired ones left out), the earliest end first */
export function useLicenseAttention() {
  const apps = useApplications();
  return useMemo(() => {
    const today = dayjs().format('YYYY-MM-DD');
    const items = (apps.data ?? [])
      .flatMap((a) => {
        const reason = licenseAttention(a, today);
        return reason ? [{ ...a, reason } as Application & { reason: LicenseReason }] : [];
      })
      .sort((a, b) => (a.license_valid_until ?? '').localeCompare(b.license_valid_until ?? '') || a.name.localeCompare(b.name));
    const counts = { expiring: 0, expired: 0 } as Record<LicenseReason, number>;
    for (const a of items) counts[a.reason]++;
    return { items, counts };
  }, [apps.data]);
}

/** Licenses of applications that end soon or have ended: counts as clickable tags plus the most urgent applications */
export function LicenseAttentionList({ limit = 5 }: { limit?: number }) {
  const { items, counts } = useLicenseAttention();
  if (!items.length) return null;
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
        {LICENSE_REASONS.filter((r) => counts[r]).map((r) => (
          <Tooltip key={r} title={LICENSE_REASON_HINT[r]}>
            <Link to={`/applications?license=${r}`}>
              <Tag color={LICENSE_STATE_META[r].color} style={{ cursor: 'pointer', marginInlineEnd: 0 }}>
                {LICENSE_STATE_META[r].label}: {counts[r]}
              </Tag>
            </Link>
          </Tooltip>
        ))}
      </div>
      {items.slice(0, limit).map((a) => (
        <div key={a.id} style={{ display: 'flex', gap: 12, alignItems: 'center' }}>
          <span className="type-icon" style={{ background: '#2563eb' }} title="Application">
            <BlockOutlined />
          </span>
          <div style={{ minWidth: 0, flex: 1 }}>
            <Link to={`/applications/${a.id}`} style={{ fontWeight: 600 }}>
              {a.name}
            </Link>
            <div className="muted" style={{ fontSize: 13.5 }}>
              {a.reason === 'expired' ? 'License ended' : 'License ends'} {fmtDate(a.license_valid_until)}
              {a.plant_code ? ` · ${a.plant_code}` : ''}
            </div>
          </div>
        </div>
      ))}
      {items.length > limit && (
        <Link to="/applications?license=due" style={{ fontSize: 13.5 }}>
          Show all {items.length} applications
        </Link>
      )}
    </div>
  );
}
