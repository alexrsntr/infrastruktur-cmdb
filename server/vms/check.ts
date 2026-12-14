import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import type { AdVmConfig, ManageEngineVmConfig, RubrikVmConfig, VmCheckResult, VmCheckStep, VmCheckStepKey, VmSettings, VmSourceSecrets } from '../../shared/vms';
import { VM_CHECK_STEPS } from '../../shared/vms';
import { ldapHint } from './connectors/ad';
import type { VmDeps } from './connectors/types';
import { networkHint, VmSourceError } from './http';
import { collectFindings, type VmSourceRow } from './service';

/** DNS / TCP / TLS probes – replaceable in tests */
export interface NetProbe {
  dns(host: string): Promise<string[]>;
  tcp(host: string, port: number, timeoutMs: number): Promise<void>;
  tls(host: string, port: number, ca?: string): Promise<{ authorized: boolean; error: string | null; subject: string | null; issuer: string | null; validTo: string | null }>;
}

export const defaultNetProbe: NetProbe = {
  async dns(host) {
    const res = await dns.promises.lookup(host, { all: true });
    return res.map((r) => r.address);
  },
  tcp(host, port, timeoutMs) {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host, port });
      const t = setTimeout(() => {
        s.destroy();
        reject(Object.assign(new Error(`No answer from ${host}:${port} within ${Math.round(timeoutMs / 1000)} s`), { code: 'ETIMEDOUT' }));
      }, timeoutMs);
      s.once('connect', () => {
        clearTimeout(t);
        s.end();
        resolve();
      });
      s.once('error', (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
  },
  tls(host, port, ca) {
    return new Promise((resolve, reject) => {
      const s = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, rejectUnauthorized: false, ...(ca?.trim() ? { ca: [...tls.rootCertificates, ca] } : {}) });
      const t = setTimeout(() => {
        s.destroy();
        reject(Object.assign(new Error('TLS handshake timed out'), { code: 'ETIMEDOUT' }));
      }, 10_000);
      s.once('secureConnect', () => {
        clearTimeout(t);
        const cert = s.getPeerCertificate();
        const name = (o: unknown) => {
          const r = o as Record<string, string> | undefined;
          return r?.CN ?? r?.O ?? null;
        };
        // host name check (rejectUnauthorized is off to be able to show the certificate)
        const altErr = cert && Object.keys(cert).length ? tls.checkServerIdentity(host, cert as tls.PeerCertificate) : undefined;
        resolve({
          authorized: s.authorized && !altErr,
          error: s.authorizationError ? String(s.authorizationError) : altErr ? 'ERR_TLS_CERT_ALTNAME_INVALID' : null,
          subject: name(cert?.subject),
          issuer: name(cert?.issuer),
          validTo: cert?.valid_to ?? null,
        });
        s.end();
      });
      s.once('error', (e) => {
        clearTimeout(t);
        reject(e);
      });
    });
  },
};

function target(source: Pick<VmSourceRow, 'kind' | 'config'>): { host: string; port: number; tls: boolean; ca?: string } | null {
  try {
    switch (source.kind) {
      case 'ad': {
        const c = source.config as unknown as AdVmConfig;
        const u = new URL(c.url);
        const secure = u.protocol === 'ldaps:';
        return { host: u.hostname, port: Number(u.port) || (secure ? 636 : 389), tls: secure, ca: c.caPem };
      }
      case 'azure':
        return { host: 'management.azure.com', port: 443, tls: true };
      case 'manageengine': {
        const c = source.config as unknown as ManageEngineVmConfig;
        const u = new URL(c.baseUrl);
        return { host: u.hostname, port: Number(u.port) || (u.protocol === 'http:' ? 80 : 443), tls: u.protocol === 'https:', ca: c.caPem };
      }
      case 'rubrik': {
        const c = source.config as unknown as RubrikVmConfig;
        const u = new URL(c.url);
        return { host: u.hostname, port: Number(u.port) || 443, tls: true, ca: c.caPem };
      }
      default:
        return null;
    }
  } catch {
    return null;
  }
}

/**
 * Step by step: DNS → TCP → TLS → sign-in → test query → data fields. Every failure comes with a hint.
 * Nothing is stored – the test query only reads the first page.
 */
export async function checkVmSource(source: Pick<VmSourceRow, 'kind' | 'config'>, settings: VmSettings, secrets: VmSourceSecrets, deps: VmDeps): Promise<VmCheckResult> {
  const probe = deps.netProbe ?? defaultNetProbe;
  const steps: VmCheckStep[] = [];
  const add = (key: VmCheckStepKey, status: VmCheckStep['status'], detail: string, hint: string | null = null) => steps.push({ key, status, detail, hint });
  const skipRest = (from: VmCheckStepKey[]) => from.forEach((k) => add(k, 'skipped', `Skipped – ${VM_CHECK_STEPS[steps.find((s) => s.status === 'failed')?.key ?? 'dns'].toLowerCase()} failed`));
  const t = target(source);
  const result: VmCheckResult = { ok: false, target: t ? `${t.host}:${t.port}` : null, steps, sample: [], count: 0 };

  if (source.kind === 'push') {
    add('dns', 'skipped', 'Push sources are not contacted – scripts send their data to the CMDB');
    result.ok = true;
    return result;
  }
  if (!t) {
    add('dns', 'failed', 'The address of the source is not a valid URL', 'Enter the full URL including https:// (or ldaps:// for Active Directory)');
    skipRest(['tcp', 'tls', 'auth', 'query', 'fields']);
    return result;
  }

  // DNS
  try {
    const addrs = net.isIP(t.host) ? [t.host] : await probe.dns(t.host);
    add('dns', 'ok', `${t.host} → ${addrs.slice(0, 4).join(', ')}`);
  } catch (err) {
    add('dns', 'failed', `${t.host}: ${(err as Error).message}`, networkHint(err) ?? 'The name cannot be resolved');
    skipRest(['tcp', 'tls', 'auth', 'query', 'fields']);
    return result;
  }
  // TCP
  try {
    await probe.tcp(t.host, t.port, 8000);
    add('tcp', 'ok', `Port ${t.port} reachable`);
  } catch (err) {
    add('tcp', 'failed', `${t.host}:${t.port}: ${(err as Error).message}`, networkHint(err));
    skipRest(['tls', 'auth', 'query', 'fields']);
    return result;
  }
  // TLS
  if (t.tls) {
    try {
      const c = await probe.tls(t.host, t.port, t.ca);
      const info = [c.subject && `issued to ${c.subject}`, c.issuer && `by ${c.issuer}`, c.validTo && `valid until ${c.validTo}`].filter(Boolean).join(', ');
      if (c.authorized) add('tls', 'ok', `Certificate trusted${info ? ` (${info})` : ''}`);
      else {
        add('tls', 'failed', `Certificate not trusted: ${c.error ?? 'unknown reason'}${info ? ` (${info})` : ''}`, networkHint({ code: c.error ?? '' }) ?? 'Paste the CA certificate (PEM) of the internal CA into the source');
        skipRest(['auth', 'query', 'fields']);
        return result;
      }
    } catch (err) {
      add('tls', 'failed', `TLS handshake: ${(err as Error).message}`, networkHint(err) ?? (source.kind === 'ad' ? 'Is LDAPS (636) enabled on the domain controller?' : null));
      skipRest(['auth', 'query', 'fields']);
      return result;
    }
  } else add('tls', 'skipped', 'Unencrypted connection (no TLS) – not recommended');

  // sign-in + test query (first page only)
  try {
    const r = await collectFindings(source, settings, secrets, deps, true);
    add('auth', 'ok', 'Signed in');
    result.count = r.found.length;
    result.sample = r.found.slice(0, 5).map((f) => f.name);
    add('query', r.found.length ? 'ok' : 'warn', r.found.length ? `${r.found.length} machine(s) on the first page, e.g. ${result.sample.join(', ')}` : 'The query returned no machines', r.found.length ? null : 'Check the permissions of the account and the search base / subscriptions');
    if (r.warnings.length) add('fields', 'warn', r.warnings.join('\n'), 'Some values cannot be read from this source – the VMs are still merged by name');
    else add('fields', 'ok', 'All expected fields found');
    result.ok = true;
  } catch (err) {
    const e = err as VmSourceError;
    const step: VmCheckStepKey = err instanceof VmSourceError ? e.step : 'query';
    const hint = err instanceof VmSourceError ? e.hint : source.kind === 'ad' ? ldapHint(err) ?? networkHint(err) : networkHint(err);
    if (step === 'query') add('auth', 'ok', 'Signed in');
    add(step, 'failed', (err as Error).message, hint);
    skipRest(step === 'auth' ? ['query', 'fields'] : ['fields']);
  }
  return result;
}
