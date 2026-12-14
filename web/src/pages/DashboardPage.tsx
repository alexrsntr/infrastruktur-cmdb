import { Link } from 'react-router';
import { Card, Col, Empty, Row, Skeleton, Tag, Typography } from 'antd';
import { BankOutlined, FileProtectOutlined, SafetyCertificateOutlined, ScheduleOutlined } from '@ant-design/icons';
import { CERT_DAYS } from '../../../shared/certificates';
import { useCertificates } from './CertificatesPage';
import dayjs from 'dayjs';
import { ACTIVITY_KIND_META, ASSET_TYPES, firstName, type AssetType } from '../../../shared/model';
import { useAssetTypes, useDashboard } from '../lib/queries';
import { AttentionList, attentionLink, LicenseAttentionList, useAttention, useLicenseAttention } from '../components/AttentionList';
import { useSession } from '../lib/session';
import { daysUntil, fmtDate } from '../lib/format';
import { PageHeader } from '../components/PageHeader';
import { StatTile } from '../components/Simple';
import { ASSET_TYPE_ICONS } from '../components/icons';
import { EntityLink, RecentActivityFeed } from '../components/ActivityLog';
import { tintBg, tintFg } from '../lib/palette';
import { VmAttentionCard } from '../components/VmChips';

function greeting() {
  const h = dayjs().hour();
  return h < 11 ? 'Good morning' : h < 18 ? 'Hello' : 'Good evening';
}

export function DashboardPage() {
  const { me, scoped } = useSession();
  const { data, isLoading } = useDashboard();
  const types = useAssetTypes();
  const attention = useAttention();
  const licenses = useLicenseAttention();
  const byType = Object.fromEntries((data?.byType ?? []).map((t) => [t.type, t.count])) as Record<string, number>;
  const name = firstName(me.user.displayName) || firstName(me.user.email);
  const certs = useCertificates({});
  const certsDue = (certs.data?.counts.expired ?? 0) + (certs.data?.counts.critical ?? 0) + (certs.data?.counts.warning ?? 0);

  return (
    <div>
      <PageHeader
        title={name ? `${greeting()}, ${name}` : greeting()}
        subtitle={scoped ? 'This is what is going on in your plants.' : 'This is what is going on in all plants.'}
      />

      {isLoading || !data ? (
        <Skeleton active paragraph={{ rows: 10 }} />
      ) : (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
          <div className="tile-grid">
            {types.shown(byType as Partial<Record<AssetType, number>>).map((t) => (
              <StatTile key={t} to={`/inventory/${ASSET_TYPES[t].slug}`} icon={ASSET_TYPE_ICONS[t]} color={ASSET_TYPES[t].color} value={byType[t] ?? 0} label={ASSET_TYPES[t].plural} />
            ))}
            <StatTile to="/activities" icon={<ScheduleOutlined />} color="#b26a00" value={data.totals.openActivities} label="Open activities" />
            <StatTile
              to={attentionLink()}
              icon={<SafetyCertificateOutlined />}
              color={attention.data?.total ? '#c4262e' : '#1e9e5a'}
              value={attention.data?.total ?? '–'}
              label="Devices need attention"
            />
            {(certs.data?.counts.total ?? 0) > 0 && (
              <StatTile
                to="/certificates?due=soon"
                icon={<FileProtectOutlined />}
                color={certsDue ? '#c4262e' : '#1e9e5a'}
                value={certsDue}
                label={`Certificates expired or expiring within ${CERT_DAYS.warning} days`}
              />
            )}
          </div>

          <Row gutter={[20, 20]}>
            <Col xs={24} xl={15}>
              <Card title="Latest activity" extra={<Link to="/activities">All activities</Link>}>
                <RecentActivityFeed limit={14} />
              </Card>
            </Col>
            <Col xs={24} xl={9}>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
                <Card title="Needs attention">
                  {!data.upcomingActivities.length && !attention.data?.total && !licenses.items.length ? (
                    <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="All good – nothing open" />
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                      {data.upcomingActivities.slice(0, 5).map((act) => {
                        const d = daysUntil(act.due_date);
                        return (
                          <div key={act.id} style={{ display: 'flex', gap: 12, alignItems: 'flex-start' }}>
                            <Tag color={ACTIVITY_KIND_META[act.kind].color} style={{ marginTop: 2 }}>
                              {ACTIVITY_KIND_META[act.kind].label}
                            </Tag>
                            <div style={{ minWidth: 0, flex: 1 }}>
                              <div style={{ fontWeight: 600 }}>{act.title}</div>
                              <div className="muted" style={{ fontSize: 13.5 }}>
                                {act.entity_label && <EntityLink type={act.entity_type} id={act.entity_id} label={act.entity_label} />}
                                {act.due_date && (
                                  <span style={{ color: d !== null && d < 0 ? '#c4262e' : undefined, fontWeight: d !== null && d < 0 ? 600 : undefined }}>
                                    {' '}
                                    · {d !== null && d < 0 ? `overdue since ${fmtDate(act.due_date)}` : `due ${fmtDate(act.due_date)}`}
                                  </span>
                                )}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                      <LicenseAttentionList />
                      <AttentionList />
                    </div>
                  )}
                </Card>

                <VmAttentionCard />

                <Card title={scoped ? 'Your plants' : 'Plants'} extra={<Link to="/plants">Show all</Link>}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    {data.byPlant.slice(0, 8).map((p) => (
                      <Link key={p.plant_id} to={`/plants/${p.plant_id}`} className="plant-row">
                        <span className="stat-icon" style={{ width: 40, height: 40, fontSize: 18, background: tintBg('#2563eb'), color: tintFg('#2563eb') }}>
                          <BankOutlined />
                        </span>
                        <span style={{ flex: 1, minWidth: 0 }}>
                          <Typography.Text strong>{p.plant_code}</Typography.Text> <span>{p.plant_name}</span>
                        </span>
                        <span className="muted">{p.count} devices</span>
                      </Link>
                    ))}
                  </div>
                  <style>{`.plant-row { display: flex; align-items: center; gap: 12px; padding: 8px 10px; border-radius: 10px; color: inherit; }
                    .plant-row:hover { background: var(--cmdb-hover); }`}</style>
                </Card>
              </div>
            </Col>
          </Row>
        </div>
      )}
    </div>
  );
}
