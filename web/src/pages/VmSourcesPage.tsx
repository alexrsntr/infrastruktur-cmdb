import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from 'react-router';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  App,
  Button,
  Card,
  Checkbox,
  Col,
  Drawer,
  Dropdown,
  Empty,
  Form,
  Input,
  InputNumber,
  Modal,
  Popconfirm,
  Radio,
  Result,
  Row,
  Segmented,
  Select,
  Space,
  Switch,
  Table,
  Tag,
  Tooltip,
  Typography,
} from 'antd';
import { ApiOutlined, CheckCircleOutlined, SafetyCertificateOutlined, DeleteOutlined, DownOutlined, EditOutlined, HistoryOutlined, PlayCircleOutlined, PlusOutlined, StopOutlined, SyncOutlined, UndoOutlined, WarningFilled } from '@ant-design/icons';
import {
  RUBRIK_OBJECT_TYPE_META,
  RUBRIK_OBJECT_TYPES,
  VM_CATEGORIES,
  VM_CATEGORY_META,
  VM_CHECK_STEPS,
  VM_IGNORE_FIELDS,
  VM_PLATFORMS,
  VM_REVIEW_REASONS,
  VM_SOURCE_KIND_META,
  VM_SOURCE_KINDS,
  type VmCategory,
  type VmCertInfo,
  type VmCheckResult,
  type VmObservation,
  type VmRun,
  type VmSettings,
  type VmSource,
  type VmSourceKind,
} from '../../../shared/vms';
import type { Asset, Paged } from '../../../shared/model';
import { errorText, http } from '../lib/api';
import { fmtDateTime, fromNow } from '../lib/format';
import { useInvalidate, usePlants } from '../lib/queries';
import { useSession } from '../lib/session';
import { tintBg, tintFg } from '../lib/palette';
import { STATUS } from '../theme';
import { PageHeader } from '../components/PageHeader';
import { SectionHead } from '../components/PageParts';
import { VM_CATEGORY_ICONS } from '../components/VmChips';

const KIND_CATEGORY: Record<VmSourceKind, VmCategory> = { ad: 'ad', azure: 'arc', manageengine: 'patch', rubrik: 'backup', checkmk: 'monitoring', push: 'other' };

/** VM inventory: sources (administrators) and the findings that need a decision */
export function VmSourcesPage() {
  const { can } = useSession();
  const location = useLocation();
  useEffect(() => {
    if (location.hash === '#review') setTimeout(() => document.getElementById('review')?.scrollIntoView({ behavior: 'smooth' }), 300);
  }, [location.hash]);
  if (!can('asset.edit')) return <Result status="403" title="No access" subTitle="The VM sources and the review are for editors, local administrators and administrators." />;
  return (
    <div>
      <PageHeader
        crumbs={[{ title: 'Virtual machines', to: '/vms' }]}
        title={can('settings.manage') ? 'Sources & review' : 'Review'}
        subtitle="Every source counts: wherever a VM is found first, it is created once – all other sources are matched to it by name. Read-only accounts, credentials stored encrypted."
      />
      {can('settings.manage') && <Sources />}
      <Review />
      {can('settings.manage') && <SettingsCard />}
    </div>
  );
}

// ---------------------------------------------------------------------------- sources

function Sources() {
  const { message } = App.useApp();
  const invalidate = useInvalidate();
  const [editing, setEditing] = useState<{ kind: VmSourceKind; source?: VmSource } | null>(null);
  const [runsOf, setRunsOf] = useState<VmSource | null>(null);
  const [running, setRunning] = useState<string | null>(null);
  const sources = useQuery({ queryKey: ['vm-sources'], queryFn: () => http.get<VmSource[]>('/api/vm-sources'), refetchInterval: (q) => (q.state.data?.some((s) => s.last_run?.status === 'running') ? 3000 : false) });

  // runs can take minutes: start them in the background, the cards follow the progress
  const run = async (s: VmSource, quiet = false) => {
    setRunning(s.id);
    try {
      await http.post(`/api/vm-sources/${s.id}/run`);
      if (!quiet) message.info(`${s.name}: sync started – the card shows the result`);
    } catch (e) {
      message.error(`${s.name}: ${errorText(e)}`);
    } finally {
      setRunning(null);
      setTimeout(invalidate, 1500);
    }
  };
  const runAll = async () => {
    const list = (sources.data ?? []).filter((x) => x.enabled && x.kind !== 'push');
    for (const s of list) await run(s, true);
    message.info(`Sync started for ${list.length} source(s)`);
  };
  const cancel = async (s: VmSource) => {
    try {
      await http.post(`/api/vm-sources/${s.id}/cancel`);
      message.info(`${s.name}: the run stops in a few seconds`);
    } catch (e) {
      message.error(`${s.name}: ${errorText(e)}`);
    } finally {
      setTimeout(invalidate, 1500);
    }
  };
  const remove = async (s: VmSource) => {
    try {
      await http.del(`/api/vm-sources/${s.id}`);
      message.success(`${s.name} removed – the VMs stay in the CMDB`);
      invalidate();
    } catch (e) {
      message.error(errorText(e));
    }
  };

  const addMenu = {
    items: VM_SOURCE_KINDS.map((k) => ({ key: k, icon: VM_CATEGORY_ICONS[KIND_CATEGORY[k]], label: VM_SOURCE_KIND_META[k].label })),
    onClick: ({ key }: { key: string }) => setEditing({ kind: key as VmSourceKind }),
  };

  return (
    <>
      <SectionHead
        title="Sources"
        extra={
          <Space wrap>
            <Button icon={<SyncOutlined />} onClick={runAll} loading={!!running} disabled={!sources.data?.length}>
              Sync all now
            </Button>
            <Dropdown menu={addMenu} trigger={['click']}>
              <Button type="primary" icon={<PlusOutlined />}>
                Add source <DownOutlined />
              </Button>
            </Dropdown>
          </Space>
        }
      />
      {!sources.isLoading && !sources.data?.length && (
        <Card style={{ marginBottom: 20 }}>
          <Empty
            image={Empty.PRESENTED_IMAGE_SIMPLE}
            description="No source yet. Start with Active Directory and Azure Arc – they know almost every VM. Then add patch management, backup and monitoring to see the gaps."
          >
            <Space wrap>
              {(['ad', 'azure', 'manageengine', 'rubrik', 'checkmk'] as VmSourceKind[]).map((k) => (
                <Button key={k} icon={VM_CATEGORY_ICONS[KIND_CATEGORY[k]]} onClick={() => setEditing({ kind: k })}>
                  {VM_SOURCE_KIND_META[k].label}
                </Button>
              ))}
            </Space>
          </Empty>
        </Card>
      )}
      <Row gutter={[16, 16]} style={{ marginBottom: 24 }}>
        {(sources.data ?? []).map((s) => {
          const cat = s.kind === 'push' ? ((s.config as unknown as { category?: VmCategory }).category ?? 'other') : KIND_CATEGORY[s.kind];
          const c = VM_CATEGORY_META[cat].color;
          const lr = s.last_run;
          const status = !s.enabled ? 'off' : !lr ? 'new' : lr.status === 'running' ? 'running' : lr.status === 'error' ? 'error' : lr.warnings.length ? 'warn' : 'ok';
          const dot = { off: [STATUS.idle, 'Disabled'], new: [STATUS.idle, 'Not run yet'], running: ['#2563eb', 'Running…'], error: [STATUS.bad, 'Error'], warn: [STATUS.warn, 'Warning'], ok: [STATUS.ok, 'OK'] }[status];
          return (
            <Col key={s.id} xs={24} md={12} xl={8}>
              <Card size="small" style={{ height: '100%', opacity: s.enabled ? 1 : 0.7 }}>
                <div style={{ display: 'flex', gap: 14, alignItems: 'flex-start' }}>
                  <span className="stat-icon" style={{ width: 46, height: 46, fontSize: 21, background: tintBg(c), color: tintFg(c) }}>
                    {VM_CATEGORY_ICONS[cat]}
                  </span>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                      <div style={{ fontWeight: 700, fontSize: 15.5 }}>{s.name}</div>
                      <span className="status-dot" style={{ ['--dot' as string]: dot[0], fontSize: 13, whiteSpace: 'nowrap' }}>
                        {dot[1]}
                      </span>
                    </div>
                    <div className="muted" style={{ fontSize: 13 }}>
                      {sourceSummary(s)}
                    </div>
                    <div style={{ display: 'flex', alignItems: 'baseline', gap: 6, marginTop: 10 }}>
                      <span style={{ fontSize: 24, fontWeight: 700 }}>{s.observations}</span>
                      <span className="muted" style={{ fontSize: 13.5 }}>
                        findings · {s.vms} linked devices{s.review ? ` · ${s.review} to review` : ''}
                      </span>
                    </div>
                    {lr && (
                      <div style={{ fontSize: 13, marginTop: 4, color: lr.status === 'error' ? tintFg(STATUS.bad) : lr.warnings.length ? tintFg(STATUS.warn) : 'var(--cmdb-text-2)', fontWeight: lr.status === 'ok' && !lr.warnings.length ? 400 : 600, whiteSpace: 'pre-wrap' }}>
                        {lr.status !== 'ok' || lr.warnings.length ? <WarningFilled style={{ marginRight: 5 }} /> : null}
                        <Tooltip title={fmtDateTime(lr.started_at)}>Last run {fromNow(lr.started_at)}</Tooltip>
                        {' · '}
                        {lr.status === 'error' ? lr.error : lr.status === 'running' ? `running… ${lr.progress ?? ''}` : `${lr.found} found · ${lr.created} created · ${lr.linked} linked${lr.warnings.length ? ` · ${lr.warnings.length} warning(s)` : ''}`}
                      </div>
                    )}
                    <div className="muted" style={{ fontSize: 12.5, marginTop: 6 }}>
                      {s.kind === 'push' ? 'Receives data through the API' : s.schedule_hours ? `Every ${s.schedule_hours} h` : 'Manual runs only'}
                      {s.auto_create ? ' · creates new VMs' : ' · new VMs go to review'}
                    </div>
                    <Space size={4} wrap style={{ marginTop: 10 }}>
                      {s.kind !== 'push' && lr?.status !== 'running' && (
                        <Button size="small" icon={<PlayCircleOutlined />} loading={running === s.id} onClick={() => run(s)} disabled={!s.enabled}>
                          Run now
                        </Button>
                      )}
                      {s.kind !== 'push' && lr?.status === 'running' && (
                        <Popconfirm title={`Cancel the run of ${s.name}?`} description="Nothing of this run is stored. Start it again with “Run now”." okText="Cancel run" cancelText="Keep running" onConfirm={() => cancel(s)}>
                          <Button size="small" danger icon={<StopOutlined />}>
                            Cancel
                          </Button>
                        </Popconfirm>
                      )}
                      <Button size="small" icon={<EditOutlined />} onClick={() => setEditing({ kind: s.kind, source: s })}>
                        Edit / check
                      </Button>
                      <Button size="small" icon={<HistoryOutlined />} onClick={() => setRunsOf(s)}>
                        Runs
                      </Button>
                      <Popconfirm title={`Remove ${s.name}?`} description="Its findings are removed, the VMs stay." okText="Remove" okButtonProps={{ danger: true }} onConfirm={() => remove(s)}>
                        <Button size="small" type="text" danger icon={<DeleteOutlined />} aria-label={`Remove ${s.name}`} />
                      </Popconfirm>
                    </Space>
                  </div>
                </div>
              </Card>
            </Col>
          );
        })}
      </Row>
      {editing && <SourceModal state={editing} onClose={() => setEditing(null)} />}
      <RunsDrawer source={runsOf} onClose={() => setRunsOf(null)} />
    </>
  );
}

function sourceSummary(s: VmSource): string {
  const c = s.config as unknown as Record<string, unknown>;
  switch (s.kind) {
    case 'ad': {
      const security = /^ldap:\/\//i.test(String(c.url ?? '')) ? ' · ⚠ unencrypted' : c.tlsVerify === false ? ' · ⚠ certificate not checked' : s.ca_info?.length ? ' · trusted certificate' : '';
      return `${String(c.url ?? '')} · ${String(c.baseDn ?? '')}${security}`;
    }
    case 'azure':
      return `Resource Graph · ${c.auth === 'client_secret' ? 'app registration' : 'managed identity (no password)'} · ${[c.includeArc && 'Arc', c.includeAzureVms && 'Azure VMs'].filter(Boolean).join(' + ')}`;
    case 'manageengine':
      return `${c.product === 'patch_manager_plus' ? 'Patch Manager Plus' : 'Endpoint Central'} · ${c.variant === 'onprem' ? 'on-premises' : 'cloud'} · ${String(c.baseUrl ?? '')}`;
    case 'rubrik':
      return `Rubrik Security Cloud · ${String(c.url ?? '')}`;
    case 'checkmk':
      return `Checkmk · ${String(c.url ?? '')} · automation user ${String(c.username ?? '')}`;
    case 'push':
      return `Push API · counts as ${VM_CATEGORY_META[(c.category as VmCategory) ?? 'other'].tool}`;
  }
}

function RunsDrawer({ source, onClose }: { source: VmSource | null; onClose: () => void }) {
  const runs = useQuery({ queryKey: ['vm-runs', source?.id], queryFn: () => http.get<VmRun[]>('/api/vm-runs', { sourceId: source!.id, limit: 50 }), enabled: !!source });
  return (
    <Drawer open={!!source} onClose={onClose} size={760} title={`Runs – ${source?.name ?? ''}`}>
      <Table<VmRun>
        rowKey="id"
        size="small"
        loading={runs.isLoading}
        dataSource={runs.data ?? []}
        pagination={false}
        expandable={{
          rowExpandable: (r) => !!r.error || r.warnings.length > 0,
          expandedRowRender: (r) => (
            <div style={{ whiteSpace: 'pre-wrap', fontSize: 13 }}>
              {r.error && <Alert type="error" showIcon message={r.error} style={{ marginBottom: 8 }} />}
              {r.warnings.map((w, i) => (
                <div key={i} style={{ color: tintFg(STATUS.warn), marginBottom: 4 }}>
                  <WarningFilled /> {w}
                </div>
              ))}
            </div>
          ),
        }}
        columns={[
          { title: 'Started', key: 'start', render: (_, r) => <Tooltip title={fmtDateTime(r.started_at)}>{fromNow(r.started_at)}</Tooltip> },
          { title: 'Trigger', dataIndex: 'trigger' },
          { title: 'Status', key: 'status', render: (_, r) => <Tag color={r.status === 'ok' ? (r.warnings.length ? 'warning' : 'success') : r.status === 'error' ? 'error' : 'processing'}>{r.status === 'ok' && r.warnings.length ? `ok · ${r.warnings.length} warning(s)` : r.status}</Tag> },
          { title: 'Found', dataIndex: 'found' },
          { title: 'Created', dataIndex: 'created' },
          { title: 'Linked', dataIndex: 'linked' },
          { title: 'Review', dataIndex: 'review' },
          { title: 'Not VMs', dataIndex: 'skipped' },
          { title: 'Ignored by rule', dataIndex: 'ignored', render: (v: number | undefined) => v ?? 0 },
          { title: 'Gone', dataIndex: 'missing' },
        ]}
      />
    </Drawer>
  );
}

// ---------------------------------------------------------------------------- source form + check

const SECRET_PLACEHOLDER = 'stored – leave empty to keep';

function SourceModal({ state, onClose }: { state: { kind: VmSourceKind; source?: VmSource }; onClose: () => void }) {
  const { message } = App.useApp();
  const invalidate = useInvalidate();
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const [checking, setChecking] = useState(false);
  const [check, setCheck] = useState<VmCheckResult | null>(null);
  const [checkError, setCheckError] = useState<string | null>(null);
  const { kind, source: s } = state;
  const isSet = (k: string) => !!s?.secrets_set.includes(k as never);
  const variant = Form.useWatch(['config', 'variant'], form) ?? 'cloud';
  const auth = Form.useWatch(['config', 'auth'], form) ?? 'managed_identity';
  const adUrl = (Form.useWatch(['config', 'url'], form) as string | undefined) ?? '';
  const tlsVerify = Form.useWatch(['config', 'tlsVerify'], form) !== false;
  const caPem = (Form.useWatch(['config', 'caPem'], form) as string | undefined) ?? '';
  // certificates of the source as stored, plus the one taken over with "Trust this certificate"
  const [trusted, setTrusted] = useState<VmCertInfo[]>(s?.ca_info ?? []);

  const initial = useMemo(() => {
    const defaults: Record<VmSourceKind, Record<string, unknown>> = {
      ad: { url: 'ldaps://', baseDn: '', bindDn: '', serversOnly: true, tlsVerify: true },
      azure: { auth: 'managed_identity', includeArc: true, includeAzureVms: true, subscriptions: [] },
      manageengine: { variant: 'cloud', product: 'endpoint_central', baseUrl: 'https://endpointcentral.manageengine.eu', accountsUrl: 'https://accounts.zoho.eu', patchStatus: true },
      rubrik: { url: 'https://', objectTypes: ['vsphere', 'hyperv', 'azure', 'gcp'] },
      checkmk: { url: 'https://', username: 'cmdb', details: true },
      push: { category: 'other' },
    };
    return {
      name: s?.name ?? (kind === 'azure' ? 'Azure Arc & Azure VMs' : kind === 'manageengine' ? 'Patch management' : kind === 'rubrik' ? 'Backup (Rubrik)' : kind === 'checkmk' ? 'Monitoring (Checkmk)' : ''),
      enabled: s?.enabled ?? true,
      auto_create: s?.auto_create ?? true,
      schedule_hours: s?.schedule_hours ?? 6,
      config: { ...defaults[kind], ...((s?.config as unknown as Record<string, unknown>) ?? {}) },
      secrets: {},
    };
  }, [s, kind]);

  const body = () => {
    const v = form.getFieldsValue(true) as Record<string, unknown> & { secrets: Record<string, string | undefined>; config: Record<string, unknown> };
    const secrets = Object.fromEntries(Object.entries(v.secrets ?? {}).filter(([, x]) => x));
    return { ...v, kind, secrets };
  };

  const runCheck = async () => {
    setChecking(true);
    setCheck(null);
    setCheckError(null);
    try {
      await form.validateFields();
      setCheck(await http.post<VmCheckResult>('/api/vm-sources/check', { ...body(), id: s?.id }));
    } catch (e) {
      if ((e as { errorFields?: unknown }).errorFields) setCheckError('Please complete the form first.');
      else setCheckError(errorText(e));
    } finally {
      setChecking(false);
    }
  };

  const save = async () => {
    setSaving(true);
    try {
      await form.validateFields();
      const out = s ? await http.put<VmSource>(`/api/vm-sources/${s.id}`, body()) : await http.post<VmSource>('/api/vm-sources', body());
      message.success(`${out.name} saved${out.kind !== 'push' && !s ? ' – use “Run now” for the first sync' : ''}`);
      invalidate();
      onClose();
    } catch (e) {
      if (!(e as { errorFields?: unknown }).errorFields) message.error(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  const secret = (name: string, label: string, extra?: React.ReactNode) => (
    <Form.Item name={['secrets', name]} label={label} extra={extra}>
      <Input.Password autoComplete="new-password" placeholder={isSet(name) ? SECRET_PLACEHOLDER : undefined} />
    </Form.Item>
  );
  /** "Trust this certificate": take over the certificate the server sent and check again */
  const trust = (offer: NonNullable<VmCheckResult['trustOffer']>) => {
    const current = ((form.getFieldValue(['config', 'caPem']) as string | undefined) ?? '').trim();
    form.setFieldValue(['config', 'caPem'], `${current ? `${current}\n` : ''}${offer.pem}`);
    if (kind === 'ad') form.setFieldValue(['config', 'tlsVerify'], true);
    setTrusted((t) => [...t.filter((x) => x.fingerprint !== offer.fingerprint), offer]);
    setCheck(null);
    setTimeout(runCheck, 50);
  };
  const removeTrusted = () => {
    form.setFieldValue(['config', 'caPem'], '');
    setTrusted([]);
    setCheck(null);
  };
  const caField = (
    <>
      {!!caPem.trim() && trusted.length > 0 && (
        <Alert
          type="success"
          showIcon
          style={{ marginBottom: 12 }}
          message={`Trusted certificate${trusted.length > 1 ? 's' : ''}`}
          description={
            <div style={{ fontSize: 13 }}>
              {trusted.map((c) => (
                <div key={c.fingerprint}>
                  <strong>{c.subject ?? 'certificate'}</strong>
                  {c.issuer && c.issuer !== c.subject ? ` · issued by ${c.issuer}` : ''}
                  {c.validTo ? ` · valid until ${c.validTo}` : ''}
                  <div className="muted mono" style={{ fontSize: 11.5, wordBreak: 'break-all' }}>
                    SHA-256 {c.fingerprint}
                  </div>
                </div>
              ))}
            </div>
          }
          action={
            <Button size="small" onClick={removeTrusted}>
              Remove
            </Button>
          }
        />
      )}
      <Form.Item
        name={['config', 'caPem']}
        label="Trusted certificates (PEM, optional)"
        extra="Easiest: “Check connection” → “Trust this certificate”. Or paste your CA certificate(s) – several PEM blocks one after the other are fine. The TLS check stays switched on."
      >
        <Input.TextArea rows={3} placeholder="-----BEGIN CERTIFICATE-----" style={{ fontFamily: 'monospace', fontSize: 12 }} />
      </Form.Item>
    </>
  );

  return (
    <Modal
      open
      width={760}
      title={`${s ? 'Edit' : 'New'} source – ${VM_SOURCE_KIND_META[kind].label}`}
      onCancel={onClose}
      destroyOnHidden
      footer={
        <Space wrap>
          {kind !== 'push' && (
            <Button icon={<CheckCircleOutlined />} loading={checking} onClick={runCheck}>
              Check connection
            </Button>
          )}
          <Button onClick={onClose}>Cancel</Button>
          <Button type="primary" loading={saving} onClick={save}>
            Save
          </Button>
        </Space>
      }
    >
      <Typography.Paragraph type="secondary">{VM_SOURCE_KIND_META[kind].description}.</Typography.Paragraph>
      <Form form={form} layout="vertical" initialValues={initial} requiredMark={false} onValuesChange={() => setCheck(null)}>
        <Row gutter={16}>
          <Col xs={24} md={12}>
            <Form.Item name="name" label="Name" rules={[{ required: true, message: 'Required' }]}>
              <Input placeholder={kind === 'ad' ? 'e.g. corp.example.com' : undefined} />
            </Form.Item>
          </Col>
          <Col xs={12} md={6}>
            <Form.Item name="schedule_hours" label="Every … hours" extra="0 = manual only">
              <InputNumber min={0} max={720} style={{ width: '100%' }} disabled={kind === 'push'} />
            </Form.Item>
          </Col>
          <Col xs={12} md={6}>
            <Form.Item name="enabled" label="Active" valuePropName="checked">
              <Switch />
            </Form.Item>
          </Col>
        </Row>
        <Form.Item name="auto_create" valuePropName="checked" extra="Off: new VMs of this source wait in “To review”.">
          <Checkbox>Create new VMs automatically (name pattern or virtual hardware)</Checkbox>
        </Form.Item>

        {kind === 'ad' && (
          <>
            <Form.Item
              name={['config', 'url']}
              label="Domain controller"
              rules={[{ required: true, pattern: /^ldaps?:\/\/[^\s/]+(:\d+)?\/?$/i, message: 'e.g. ldaps://dc01.corp.example.com:636 or ldap://dc01.corp.example.com:389' }]}
              extra="ldaps:// (636, encrypted – recommended) or ldap:// (389, unencrypted)"
            >
              <Input placeholder="ldaps://dc01.corp.example.com:636" />
            </Form.Item>
            <Row gutter={16}>
              <Col xs={24} md={12}>
                <Form.Item name={['config', 'baseDn']} label="Search base (DN)" rules={[{ required: true }]}>
                  <Input placeholder="DC=corp,DC=example,DC=com" />
                </Form.Item>
              </Col>
              <Col xs={24} md={12}>
                <Form.Item name={['config', 'bindDn']} label="Service account" rules={[{ required: true }]} extra="Full DN or user@domain – read rights are enough">
                  <Input placeholder="svc-cmdb@corp.example.com" />
                </Form.Item>
              </Col>
            </Row>
            {secret('bindPassword', 'Password')}
            <Form.Item name={['config', 'serversOnly']} valuePropName="checked">
              <Checkbox>Only computers with a server operating system</Checkbox>
            </Form.Item>
            {/^ldap:\/\//i.test(adUrl) ? (
              <Alert type="warning" showIcon style={{ marginBottom: 16 }} message="Unencrypted: the password of the service account is sent in clear text" description="Prefer ldaps:// – with “Check connection” → “Trust this certificate” no certificate has to be exported. Many domain controllers refuse this sign-in anyway (LDAP signing)." />
            ) : (
              <>
                <Form.Item name={['config', 'tlsVerify']} valuePropName="checked" getValueProps={(v) => ({ checked: v === false })} normalize={(checked: boolean) => !checked}>
                  <Checkbox>Do not check the certificate (encrypted, but not verified – not recommended)</Checkbox>
                </Form.Item>
                {!tlsVerify && <Alert type="warning" showIcon style={{ marginBottom: 16 }} message="Any certificate is accepted – someone in between could pretend to be the domain controller and read the password." />}
                {tlsVerify && caField}
              </>
            )}
          </>
        )}

        {kind === 'azure' && (
          <>
            <Form.Item name={['config', 'auth']} label="Sign-in">
              <Radio.Group
                options={[
                  { value: 'managed_identity', label: 'Managed identity of the web app (recommended, no password)' },
                  { value: 'client_secret', label: 'App registration with secret (e.g. for a local test)' },
                ]}
              />
            </Form.Item>
            {auth === 'managed_identity' ? (
              <Form.Item name={['config', 'managedIdentityClientId']} label="Client ID of a user-assigned identity (optional)" extra="Empty = the system-assigned identity. It needs the role “Reader” on the subscriptions or the management group.">
                <Input placeholder="optional" />
              </Form.Item>
            ) : (
              <Row gutter={16}>
                <Col xs={24} md={12}>
                  <Form.Item name={['config', 'tenantId']} label="Tenant ID" rules={[{ required: true }]}>
                    <Input />
                  </Form.Item>
                </Col>
                <Col xs={24} md={12}>
                  <Form.Item name={['config', 'clientId']} label="Client ID" rules={[{ required: true }]}>
                    <Input />
                  </Form.Item>
                </Col>
                <Col span={24}>{secret('clientSecret', 'Client secret')}</Col>
              </Row>
            )}
            <Form.Item name={['config', 'subscriptions']} label="Subscriptions (optional)" extra="Empty = every subscription the identity can read. Paste subscription IDs to limit it.">
              <Select mode="tags" tokenSeparators={[',', ' ', ';']} placeholder="all readable subscriptions" open={false} />
            </Form.Item>
            <Space size={24}>
              <Form.Item name={['config', 'includeArc']} valuePropName="checked">
                <Checkbox>Azure Arc servers</Checkbox>
              </Form.Item>
              <Form.Item name={['config', 'includeAzureVms']} valuePropName="checked">
                <Checkbox>Azure virtual machines</Checkbox>
              </Form.Item>
            </Space>
          </>
        )}

        {kind === 'manageengine' && (
          <>
            <Row gutter={16}>
              <Col xs={24} md={12}>
                <Form.Item name={['config', 'variant']} label="Variant">
                  <Radio.Group options={[{ value: 'cloud', label: 'Cloud (Zoho)' }, { value: 'onprem', label: 'Own server' }]} />
                </Form.Item>
              </Col>
              <Col xs={24} md={12}>
                <Form.Item name={['config', 'product']} label="Product">
                  <Select options={[{ value: 'endpoint_central', label: 'Endpoint Central' }, { value: 'patch_manager_plus', label: 'Patch Manager Plus' }]} />
                </Form.Item>
              </Col>
            </Row>
            <Form.Item name={['config', 'baseUrl']} label="Server URL" rules={[{ required: true, pattern: /^https:\/\/\S+$/i, message: 'https://… – e.g. https://endpointcentral.manageengine.eu' }]} extra={variant === 'cloud' ? 'Your data centre, e.g. https://endpointcentral.manageengine.eu (or .com)' : 'e.g. https://patch.corp.example.com:8383'}>
              <Input />
            </Form.Item>
            {variant === 'cloud' ? (
              <>
                <Row gutter={16}>
                  <Col xs={24} md={12}>
                    <Form.Item name={['config', 'accountsUrl']} label="Zoho accounts URL" rules={[{ required: true }]} extra="Same data centre: https://accounts.zoho.eu (or .com)">
                      <Input />
                    </Form.Item>
                  </Col>
                  <Col xs={24} md={12}>
                    <Form.Item name={['config', 'clientId']} label="Client ID (Self Client)" rules={[{ required: true }]}>
                      <Input />
                    </Form.Item>
                  </Col>
                </Row>
                <Row gutter={16}>
                  <Col xs={24} md={12}>
                    {secret('clientSecret', 'Client secret')}
                  </Col>
                  <Col xs={24} md={12}>
                    {secret('refreshToken', 'Refresh token', 'Generated in the Zoho API console with the READ scopes')}
                  </Col>
                </Row>
              </>
            ) : (
              <>
                {secret('apiToken', 'API token', 'Admin → Integrations → API Explorer → Authentication (user with read rights)')}
                {caField}
              </>
            )}
            <Form.Item name={['config', 'patchStatus']} valuePropName="checked">
              <Checkbox>Also read the patch status (missing patches)</Checkbox>
            </Form.Item>
          </>
        )}

        {kind === 'rubrik' && (
          <>
            <Form.Item name={['config', 'url']} label="Rubrik Security Cloud URL" rules={[{ required: true, pattern: /^https:\/\/\S+$/i, message: 'e.g. https://example.my.rubrik.com' }]}>
              <Input placeholder="https://example.my.rubrik.com" />
            </Form.Item>
            <Row gutter={16}>
              <Col xs={24} md={12}>
                <Form.Item name={['config', 'clientId']} label="Service account client ID" rules={[{ required: true }]}>
                  <Input />
                </Form.Item>
              </Col>
              <Col xs={24} md={12}>
                {secret('clientSecret', 'Client secret')}
              </Col>
            </Row>
            <Form.Item name={['config', 'objectTypes']} label="Object types">
              <Checkbox.Group options={RUBRIK_OBJECT_TYPES.map((t) => ({ value: t, label: RUBRIK_OBJECT_TYPE_META[t].label }))} />
            </Form.Item>
            {caField}
          </>
        )}

        {kind === 'checkmk' && (
          <>
            <Form.Item
              name={['config', 'url']}
              label="Checkmk site URL"
              rules={[{ required: true, pattern: /^https:\/\/[^/\s]+\/[^/\s]+/i, message: 'The address of the site, e.g. https://monitoring.example.com/mysite' }]}
              extra="The address you open Checkmk with, up to the site name – e.g. https://monitoring.example.com/mysite. With distributed monitoring: the central site."
            >
              <Input placeholder="https://monitoring.example.com/mysite" />
            </Form.Item>
            <Row gutter={16}>
              <Col xs={24} md={12}>
                <Form.Item name={['config', 'username']} label="Automation user" rules={[{ required: true }]} extra="Setup → Users → Add user → “Automation secret for machine accounts”">
                  <Input placeholder="cmdb" />
                </Form.Item>
              </Col>
              <Col xs={24} md={12}>
                {secret('apiToken', 'Automation secret')}
              </Col>
            </Row>
            <Form.Item name={['config', 'details']} valuePropName="checked" extra="Per VM: CPU and RAM as the average of the last 7 days (metrics API, Checkmk 2.2 or newer) and the free disk space – a few requests per VM, so a run takes longer.">
              <Checkbox>Also read CPU, RAM and disk space of the VMs</Checkbox>
            </Form.Item>
            {caField}
          </>
        )}

        {kind === 'push' && (
          <>
            <Form.Item name={['config', 'category']} label="The reported VMs count as">
              <Select options={VM_CATEGORIES.map((c) => ({ value: c, label: VM_CATEGORY_META[c].tool }))} />
            </Form.Item>
            <PushHelp id={s?.id} />
          </>
        )}
      </Form>
      {checkError && <Alert type="error" showIcon message={checkError} style={{ marginTop: 8 }} />}
      {check && <CheckResultView result={check} onTrust={trust} />}
    </Modal>
  );
}

const STEP_TAG = { ok: ['success', 'OK'], warn: ['warning', 'Warning'], failed: ['error', 'Failed'], skipped: ['default', 'Skipped'] } as const;

export function CheckResultView({ result, onTrust }: { result: VmCheckResult; onTrust?: (offer: NonNullable<VmCheckResult['trustOffer']>) => void }) {
  return (
    <Card size="small" style={{ marginTop: 12 }} title={result.ok ? 'Connection works' : 'Connection does not work yet'} extra={result.target && <Typography.Text type="secondary">{result.target}</Typography.Text>}>
      {result.steps.map((st) => (
        <div key={st.key} style={{ marginBottom: 10 }}>
          <Space size={6} wrap>
            <Tag color={STEP_TAG[st.status][0]}>{STEP_TAG[st.status][1]}</Tag>
            <Typography.Text strong>{VM_CHECK_STEPS[st.key]}</Typography.Text>
          </Space>
          <div style={{ whiteSpace: 'pre-wrap', fontSize: 13.5, marginTop: 2 }}>
            <Typography.Text type={st.status === 'failed' ? 'danger' : st.status === 'skipped' ? 'secondary' : undefined}>{st.detail}</Typography.Text>
          </div>
          {st.hint && (
            <div style={{ fontSize: 13, color: tintFg(st.status === 'failed' ? STATUS.bad : STATUS.warn), marginTop: 2 }}>
              → {st.hint}
            </div>
          )}
        </div>
      ))}
      {result.trustOffer && onTrust && (
        <div style={{ border: '1px solid var(--cmdb-border)', borderRadius: 10, padding: 12, marginTop: 4, background: 'var(--cmdb-surface)' }}>
          <div style={{ fontWeight: 650, marginBottom: 4 }}>The server presents this {result.trustOffer.isCa ? 'CA' : 'certificate'}:</div>
          <div style={{ fontSize: 13.5 }}>
            <strong>{result.trustOffer.subject ?? 'certificate'}</strong>
            {result.trustOffer.issuer && result.trustOffer.issuer !== result.trustOffer.subject ? ` · issued by ${result.trustOffer.issuer}` : ''}
            {result.trustOffer.validTo ? ` · valid until ${result.trustOffer.validTo}` : ''}
          </div>
          <div className="muted mono" style={{ fontSize: 11.5, wordBreak: 'break-all', margin: '2px 0 8px' }}>
            SHA-256 {result.trustOffer.fingerprint}
          </div>
          <Space wrap>
            <Button type="primary" icon={<SafetyCertificateOutlined />} onClick={() => onTrust(result.trustOffer!)}>
              Trust this certificate
            </Button>
            <Typography.Text type="secondary" style={{ fontSize: 12.5 }}>
              Compare the fingerprint with your CA if in doubt. From then on the connection is encrypted and checked; the host name is still verified.
            </Typography.Text>
          </Space>
        </div>
      )}
    </Card>
  );
}

function PushHelp({ id }: { id?: string }) {
  const url = `${window.location.origin}/api/vm-sources/${id ?? '<source id>'}/observations`;
  return (
    <Alert
      type="info"
      showIcon
      icon={<ApiOutlined />}
      message="How to report VMs"
      description={
        <div style={{ fontSize: 13 }}>
          <div>
            Create an API token with role Editor and without plant restriction (Settings → API tokens), then send the complete list with <code>PUT</code>:
          </div>
          <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12, marginTop: 6, marginBottom: 0 }}>{`curl -X PUT -H "Authorization: Bearer cmdb_…" -H "Content-Type: application/json" \\
  ${url} \\
  -d '{"items":[{"name":"MUCVMSQL02","os":"Windows Server 2022","platform":"Hyper-V","vcpu":4,"ram_gb":16}],"complete":true}'`}</pre>
          <div className="muted" style={{ marginTop: 6 }}>complete = true: VMs missing from the list are marked as “no longer reported”.</div>
        </div>
      }
    />
  );
}

// ---------------------------------------------------------------------------- review

function Review() {
  const { message } = App.useApp();
  const { can } = useSession();
  const invalidate = useInvalidate();
  const plants = usePlants();
  const [state, setState] = useState<'review' | 'ignored' | 'skipped'>('review');
  const [linking, setLinking] = useState<VmObservation | null>(null);
  const [creating, setCreating] = useState<VmObservation | null>(null);
  const list = useQuery({ queryKey: ['vm-observations', state], queryFn: () => http.get<VmObservation[]>('/api/vm-observations', { state }) });

  const act = async (o: VmObservation, action: string, body?: object, done?: string) => {
    try {
      await http.post(`/api/vm-observations/${o.id}/${action}`, body);
      message.success(done ?? 'Done');
      invalidate();
    } catch (e) {
      message.error(errorText(e));
    }
  };

  const actions = (o: VmObservation) => {
    if (state === 'ignored' && o.ignore_rule)
      return (
        <Space wrap size={6} style={{ justifyContent: 'flex-end' }}>
          {can('asset.write') && (
            <Button size="small" onClick={() => setCreating(o)}>
              Create VM anyway
            </Button>
          )}
          <Button size="small" onClick={() => setLinking(o)}>Link to…</Button>
        </Space>
      );
    if (state !== 'review')
      return (
        <Button icon={<UndoOutlined />} onClick={() => act(o, 'reset', undefined, 'Matched again')}>
          Match again
        </Button>
      );
    const merge = o.review_asset_id && o.review_reason !== 'unknown_plant';
    return (
      <Space wrap size={6} style={{ justifyContent: 'flex-end' }}>
        {merge && (
          <Button size="small" type={o.review_reason === 'domain_mismatch' || o.review_reason === 'ambiguous' ? 'default' : 'primary'} onClick={() => act(o, 'link', { asset_id: o.review_asset_id }, `Linked with ${o.review_asset_name}`)}>
            {o.review_asset_type === 'vm' ? 'Merge' : 'Link to device'}
          </Button>
        )}
        {can('asset.write') && (
          <Button size="small" type={merge && o.review_reason !== 'domain_mismatch' && o.review_reason !== 'ambiguous' ? 'default' : 'primary'} onClick={() => setCreating(o)}>
            {o.review_reason === 'domain_mismatch' || o.review_reason === 'ambiguous' ? 'Keep separate (new VM)' : 'Create VM'}
          </Button>
        )}
        <Button size="small" onClick={() => setLinking(o)}>Link to…</Button>
        <Button size="small" type="text" onClick={() => act(o, 'ignore', undefined, `${o.name} ignored`)}>
          Ignore
        </Button>
      </Space>
    );
  };

  const suggestion = (o: VmObservation) => {
    if (state === 'skipped') return 'No VM name and no virtual hardware – nothing to do';
    if (state === 'ignored' && o.ignore_rule) return 'Generated machine – not created (rules below)';
    if (state === 'ignored') return 'Ignored – not linked, not created';
    if (o.review_asset_id)
      return (
        <span>
          {o.review_reason === 'domain_mismatch' || o.review_reason === 'ambiguous' ? 'Probably a different machine than ' : o.review_asset_type === 'vm' ? 'Same VM as ' : 'Device '}
          <Link to={`/assets/${o.review_asset_id}`}>{o.review_asset_name}</Link>
        </span>
      );
    if (o.review_reason === 'unknown_plant') return `Choose the plant once – or add “${o.name_key.slice(0, 3)}” as a plant`;
    return 'Create the VM or link it to an existing device';
  };

  return (
    <div id="review">
      <SectionHead
        title={
          <span>
            {state === 'review' ? 'To review' : state === 'ignored' ? 'Ignored' : 'Not VMs'}{' '}
            {!!list.data?.length && (
              <Tag color={state === 'review' ? 'purple' : 'default'} style={{ marginLeft: 6, fontSize: 14 }}>
                {list.data.length}
              </Tag>
            )}
          </span>
        }
        extra={
          <Segmented
            value={state}
            onChange={(v) => setState(v as typeof state)}
            options={[
              { value: 'review', label: 'To review' },
              { value: 'ignored', label: 'Ignored' },
              { value: 'skipped', label: 'Not VMs' },
            ]}
          />
        }
      />
      <Card style={{ marginBottom: 24 }}>
        <Table<VmObservation>
          rowKey="id"
          loading={list.isLoading}
          dataSource={list.data ?? []}
          pagination={(list.data?.length ?? 0) > 50 ? { pageSize: 50 } : false}
          scroll={{ x: 1000 }}
          locale={{ emptyText: <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={state === 'review' ? 'Nothing to decide – every finding is matched.' : 'Nothing here.'} /> }}
          columns={[
            {
              title: 'Found',
              key: 'name',
              width: 210,
              render: (_, o) => (
                <div>
                  <span className="mono" style={{ fontWeight: 650 }}>
                    {o.name}
                  </span>
                  <div className="muted" style={{ fontSize: 12.5 }}>
                    {[o.plant_code, o.data.os].filter(Boolean).join(' · ')}
                  </div>
                </div>
              ),
            },
            {
              title: 'Where',
              key: 'where',
              width: 200,
              render: (_, o) => (
                <Tooltip title={o.data.fqdn ?? undefined}>
                  <span className="vm-chip" style={{ background: tintBg(VM_CATEGORY_META[o.category].color), color: tintFg(VM_CATEGORY_META[o.category].color) }}>
                    {VM_CATEGORY_ICONS[o.category]} {o.source_name}
                  </span>
                </Tooltip>
              ),
            },
            {
              title: state === 'review' ? 'Why it needs a decision' : 'Why',
              key: 'why',
              width: 260,
              render: (_, o) =>
                o.review_reason ? VM_REVIEW_REASONS[o.review_reason] : o.ignore_rule ? <span>Rule: {o.ignore_rule}</span> : state === 'skipped' ? 'Not recognised as a VM' : state === 'ignored' ? 'Ignored by hand' : '–',
            },
            { title: 'Suggestion', key: 'suggestion', render: (_, o) => suggestion(o) },
            { title: '', key: 'actions', width: 400, align: 'right', render: (_, o) => actions(o) },
          ]}
        />
      </Card>
      {creating && (
        <CreateModal
          obs={creating}
          plants={(plants.data ?? []).map((p) => ({ value: p.id, label: `${p.code} – ${p.name}` }))}
          onClose={() => setCreating(null)}
          onDone={(plantId) => {
            const o = creating;
            setCreating(null);
            void act(o, 'create', { plant_id: plantId }, `${o.name_key} created`);
          }}
        />
      )}
      {linking && <LinkModal obs={linking} onClose={() => setLinking(null)} onDone={(assetId, name) => { const o = linking; setLinking(null); void act(o, 'link', { asset_id: assetId }, `Linked with ${name}`); }} />}
    </div>
  );
}

function CreateModal({ obs, plants, onClose, onDone }: { obs: VmObservation; plants: { value: string; label: string }[]; onClose: () => void; onDone: (plantId: string | null) => void }) {
  const [plantId, setPlantId] = useState<string | null>(obs.plant_id);
  return (
    <Modal open title={`Create VM ${obs.name_key}`} okText="Create" onCancel={onClose} onOk={() => onDone(plantId)}>
      <Typography.Paragraph type="secondary">The VM is created with the name {obs.name_key}. Values from the source fill the empty fields.</Typography.Paragraph>
      <Form layout="vertical">
        <Form.Item label="Plant">
          <Select showSearch optionFilterProp="label" allowClear value={plantId ?? undefined} onChange={(v) => setPlantId(v ?? null)} options={plants} placeholder="Choose the plant" />
        </Form.Item>
      </Form>
    </Modal>
  );
}

function LinkModal({ obs, onClose, onDone }: { obs: VmObservation; onClose: () => void; onDone: (assetId: string, name: string) => void }) {
  const [q, setQ] = useState(obs.name_key);
  const [value, setValue] = useState<string | null>(null);
  const res = useQuery({ queryKey: ['assets', 'link', q], queryFn: () => http.get<Paged<Asset>>('/api/assets', { q, pageSize: 20 }), enabled: q.length >= 2 });
  const options = (res.data?.items ?? []).map((a) => ({ value: a.id, label: `${a.name} · ${a.type}${a.plant_code ? ` · ${a.plant_code}` : ''}` }));
  return (
    <Modal open title={`Link ${obs.name} to a device`} okText="Link" okButtonProps={{ disabled: !value }} onCancel={onClose} onOk={() => value && onDone(value, options.find((o) => o.value === value)?.label ?? '')}>
      <Select
        showSearch
        style={{ width: '100%' }}
        placeholder="Search device by name"
        filterOption={false}
        onSearch={setQ}
        searchValue={q}
        value={value ?? undefined}
        onChange={setValue}
        options={options}
        loading={res.isFetching}
        notFoundContent={q.length < 2 ? 'Type at least 2 characters' : 'No device found'}
      />
    </Modal>
  );
}

// ---------------------------------------------------------------------------- naming rules

function SettingsCard() {
  const { message } = App.useApp();
  const invalidate = useInvalidate();
  const [form] = Form.useForm<VmSettings>();
  const settings = useQuery({ queryKey: ['vm-settings'], queryFn: () => http.get<VmSettings>('/api/vm-settings') });
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (settings.data) form.setFieldsValue(settings.data);
  }, [settings.data, form]);
  const save = async () => {
    setSaving(true);
    try {
      const res = await http.put<VmSettings & { applied?: { ignored: number; released: number } }>('/api/vm-settings', await form.validateFields());
      const a = res.applied;
      message.success(
        a && (a.ignored || a.released)
          ? `Rules saved – ${a.ignored} finding(s) ignored${a.released ? `, ${a.released} matched again` : ''}`
          : 'Rules saved – the naming rules apply from the next run',
      );
      invalidate();
    } catch (e) {
      if (!(e as { errorFields?: unknown }).errorFields) message.error(errorText(e));
    } finally {
      setSaving(false);
    }
  };
  return (
    <>
      <SectionHead title="Rules" />
      <Card
        extra={
          <Button type="primary" loading={saving} onClick={save}>
            Save rules
          </Button>
        }
        title="Naming and matching"
      >
        <Form form={form} layout="vertical">
          <Row gutter={16}>
            <Col xs={24} md={8}>
              <Form.Item name="vmPattern" label="VM name pattern (regular expression)" extra="Default ^[A-Z0-9]{3}VM: three-letter location code, then “VM”, e.g. DETVMIT2">
                <Input style={{ fontFamily: 'monospace' }} />
              </Form.Item>
            </Col>
            <Col xs={12} md={4}>
              <Form.Item name="prefixLength" label="Plant code letters" extra="The first N letters = plant code (0 = off)">
                <InputNumber min={0} max={10} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={12} md={6}>
              <Form.Item name="staleDays" label="Outdated after (days)" extra="AD logon, patch agent contact">
                <InputNumber min={1} max={3650} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
            <Col xs={12} md={6}>
              <Form.Item name="backupMaxAgeHours" label="Backup older than (hours)" extra="Newest snapshot older → orange">
                <InputNumber min={1} max={8760} style={{ width: '100%' }} />
              </Form.Item>
            </Col>
          </Row>
          <Typography.Text strong>Platform from the hardware (Azure Arc, patch management)</Typography.Text>
          <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
            The first rule whose text appears in manufacturer / model / cloud provider wins.
          </Typography.Paragraph>
          <Form.List name="platformRules">
            {(fields, { add, remove }) => (
              <>
                <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(520px, 1fr))', gap: '4px 24px' }}>
                {fields.map((f) => (
                  <Space key={f.key} align="start" style={{ display: 'flex' }}>
                    <Form.Item name={[f.name, 'match']} rules={[{ required: true, message: 'Text' }]} style={{ marginBottom: 0 }}>
                      <Input placeholder="e.g. VMware" style={{ width: 200 }} />
                    </Form.Item>
                    <Form.Item name={[f.name, 'platform']} style={{ marginBottom: 0 }}>
                      <Select style={{ width: 190 }} options={VM_PLATFORMS.map((p) => ({ value: p, label: p }))} />
                    </Form.Item>
                    <Form.Item name={[f.name, 'virtual']} valuePropName="checked" style={{ marginBottom: 0 }}>
                      <Checkbox>virtual</Checkbox>
                    </Form.Item>
                    <Button type="text" danger icon={<DeleteOutlined />} onClick={() => remove(f.name)} aria-label="Remove rule" />
                  </Space>
                ))}
                </div>
                <Button icon={<PlusOutlined />} onClick={() => add({ match: '', platform: 'Other', virtual: true })} style={{ marginTop: 6 }}>
                  Add rule
                </Button>
              </>
            )}
          </Form.List>
          <div style={{ marginTop: 24 }}>
            <Typography.Text strong>Ignore automatically</Typography.Text>
            <Typography.Paragraph type="secondary" style={{ marginBottom: 8 }}>
              Generated machines such as Databricks cluster nodes or Kubernetes nodes: findings that match a rule are never created and never land in “To review” –
              they are listed under Ignored. A VM that is already linked stays linked. Saving applies the rules to everything already found.
            </Typography.Paragraph>
            <Form.List name="ignoreRules">
              {(fields, { add, remove }) => (
                <>
                  {fields.map((f) => (
                    <IgnoreRuleRow key={f.key} name={f.name} onRemove={() => remove(f.name)} />
                  ))}
                  <Button icon={<PlusOutlined />} onClick={() => add({ field: 'name', match: '', label: '' })} style={{ marginTop: 6 }}>
                    Add rule
                  </Button>
                </>
              )}
            </Form.List>
          </div>
        </Form>
      </Card>
    </>
  );
}

function IgnoreRuleRow({ name, onRemove }: { name: number; onRemove: () => void }) {
  const field = (Form.useWatch(['ignoreRules', name, 'field']) ?? 'name') as keyof typeof VM_IGNORE_FIELDS;
  const meta = VM_IGNORE_FIELDS[field] ?? VM_IGNORE_FIELDS.name;
  return (
    <Space align="start" wrap style={{ display: 'flex', marginBottom: 4 }}>
      <Form.Item name={[name, 'field']} style={{ marginBottom: 0 }}>
        <Select style={{ width: 190 }} options={Object.entries(VM_IGNORE_FIELDS).map(([value, m]) => ({ value, label: m.label }))} />
      </Form.Item>
      <Form.Item name={[name, 'match']} rules={[{ required: true, message: 'Pattern' }]} style={{ marginBottom: 0 }}>
        <Input placeholder={meta.placeholder} title={meta.hint} style={{ width: 240, fontFamily: 'monospace' }} />
      </Form.Item>
      <Form.Item name={[name, 'label']} style={{ marginBottom: 0 }}>
        <Input placeholder="Description, e.g. Databricks cluster node" style={{ width: 380 }} />
      </Form.Item>
      <Button type="text" danger icon={<DeleteOutlined />} onClick={onRemove} aria-label="Remove rule" />
    </Space>
  );
}
