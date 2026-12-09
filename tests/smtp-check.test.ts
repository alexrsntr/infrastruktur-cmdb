import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { SMTPServer } from 'smtp-server';
import type { Express } from 'express';
import type { Pool } from 'pg';
import { login, setupTestApp, type Session } from './helpers';
import { checkSmtpConnection, parseResolvConf } from '../server/services/smtpCheck';

let app: Express;
let pool: Pool;
let admin: Session;
let viewer: Session;
let smtp: SMTPServer;
let smtpPort: number;

beforeAll(async () => {
  ({ app, pool } = await setupTestApp());
  admin = await login(app, 'admin');
  viewer = await login(app, 'viewer');
  smtp = new SMTPServer({ authOptional: true, disabledCommands: ['STARTTLS'], banner: 'check relay', logger: false });
  await new Promise<void>((resolve) => smtp.listen(0, '127.0.0.1', resolve));
  smtpPort = (smtp.server.address() as AddressInfo).port;
});

afterAll(async () => {
  await new Promise<void>((resolve) => smtp.close(() => resolve()));
  await pool.end();
});

describe('SMTP connection check', () => {
  it('resolves the host and reads the greeting of the server', async () => {
    const res = (await admin.post('/api/settings/email/check', { host: 'localhost', port: smtpPort }).expect(200)).body;
    expect(res.dns).toMatchObject({ status: 'ok', addresses: expect.arrayContaining([expect.stringMatching(/^(127\.0\.0\.1|::1)$/)]) });
    expect(res.dnsServer).toBeNull();
    expect(res.environment).toMatchObject({ azure: false, vnetIp: null });

    const byIp = (await admin.post('/api/settings/email/check', { host: '127.0.0.1', port: smtpPort }).expect(200)).body;
    expect(byIp.dns.status).toBe('skipped');
    expect(byIp.tcp).toMatchObject({ status: 'ok', address: '127.0.0.1', banner: expect.stringMatching(/^220 .*check relay/) });
    expect(byIp.hints.join(' ')).toMatch(/network path works/);

    const log = (await admin.get('/api/audit?action=settings.smtp-check').expect(200)).body;
    expect(JSON.stringify(log)).toContain('settings.smtp-check');
  });

  it('reports an unknown host, a closed port and an unreachable DNS server', async () => {
    const unknown = (await admin.post('/api/settings/email/check', { host: 'no-such-relay.invalid', port: 25, dnsServer: '127.0.0.1' }).expect(200)).body;
    expect(unknown.dns).toMatchObject({ status: 'failed', addresses: [] });
    expect(unknown.dnsServer).toMatchObject({ status: 'failed', server: '127.0.0.1' });
    expect(unknown.tcp.status).toBe('skipped');
    expect(unknown.hints.length).toBeGreaterThan(0);

    // a port without a server: the closed SMTP test server's port is free again after close, so use port 1
    const closed = (await admin.post('/api/settings/email/check', { host: '127.0.0.1', port: 1 }).expect(200)).body;
    expect(closed.tcp).toMatchObject({ status: 'failed', code: 'ECONNREFUSED' });
  });

  it('validates the input and is only for administrators', async () => {
    await admin.post('/api/settings/email/check', { host: 'relay', port: 25, dnsServer: 'dns.example.com' }).expect(400);
    await admin.post('/api/settings/email/check', { host: 'bad host!', port: 25 }).expect(400);
    await admin.post('/api/settings/email/check', {}).expect(400); // no SMTP server saved yet
    await viewer.post('/api/settings/email/check', { host: '127.0.0.1', port: smtpPort }).expect(403);
  });

  it('explains a missing virtual network integration in Azure', async () => {
    const res = await checkSmtpConnection(
      { host: 'no-such-relay.invalid', port: 25 },
      { env: { WEBSITE_SITE_NAME: 'cmdb-test' }, resolvConf: '/nonexistent', dnsTimeoutMs: 3000 },
    );
    expect(res.environment).toMatchObject({ azure: true, vnetIp: null });
    expect(res.hints[0]).toMatch(/no virtual network integration/);

    const integrated = await checkSmtpConnection(
      { host: 'no-such-relay.invalid', port: 25 },
      { env: { WEBSITE_SITE_NAME: 'cmdb-test', WEBSITE_PRIVATE_IP: '10.210.160.4', WEBSITE_DNS_SERVER: '10.1.0.4' }, resolvConf: '/nonexistent', dnsTimeoutMs: 3000 },
    );
    expect(integrated.environment).toMatchObject({ vnetIp: '10.210.160.4', dnsServerSetting: ['10.1.0.4'] });
    expect(integrated.hints.join(' ')).not.toMatch(/no virtual network integration/);
  });

  it('reads name servers and search domains from resolv.conf', () => {
    expect(parseResolvConf('# generated\nnameserver 168.63.129.16\nnameserver 10.1.0.4\nsearch corp.local example.com\noptions ndots:0\n')).toEqual({
      servers: ['168.63.129.16', '10.1.0.4'],
      search: ['corp.local', 'example.com'],
    });
  });
});
