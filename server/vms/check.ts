import dns from 'node:dns';
import net from 'node:net';
import tls from 'node:tls';
import type { AdVmConfig, CheckmkVmConfig, ManageEngineVmConfig, RubrikVmConfig, VmCertInfo, VmCheckResult, VmCheckStep, VmCheckStepKey, VmSettings, VmSourceSecrets } from '../../shared/vms';
import { VM_CHECK_STEPS } from '../../shared/vms';
import { ldapHint } from './connectors/ad';
import type { VmDeps } from './connectors/types';
import { networkHint, tlsTrustOptions, VmSourceError } from './http';
import { collectFindings, type VmSourceRow } from './service';

export interface TlsProbeResult {
  authorized: boolean;
  error: string | null;
  subject: string | null;
  issuer: string | null;
  validTo: string | null;
  /** the chain as received / verified: server certificate first */
  chain?: (VmCertInfo & { pem: string })[];
}

/** DNS / TCP / TLS probes – replaceable in tests */
export interface NetProbe {
  dns(host: string): Promise<string[]>;
  tcp(host: string, port: number, timeoutMs: number): Promise<void>;
  tls(host: string, port: number, ca?: string): Promise<TlsProbeResult>;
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
      // rejectUnauthorized off, to be able to show (and offer) the certificate – the result says whether it is trusted
      const s = tls.connect({ host, port, servername: net.isIP(host) ? undefined : host, ...tlsTrustOptions(ca), rejectUnauthorized: false });
      const t = setTimeout(() => {
        s.destroy();
        reject(Object.assign(new Error('TLS handshake timed out'), { code: 'ETIMEDOUT' }));
      }, 10_000);
      s.once('secureConnect', () => {
        clearTimeout(t);
        const cert = s.getPeerCertificate(true);
        const name = (o: unknown) => {
          const r = o as Record<string, string> | undefined;
          return r?.CN ?? r?.O ?? null;
        };
        const chain: (VmCertInfo & { pem: string })[] = [];
        let c: tls.DetailedPeerCertificate | undefined = cert && Object.keys(cert).length ? cert : undefined;
        while (c && chain.length < 10 && !chain.some((x) => x.fingerprint === c!.fingerprint256)) {
          chain.push({
            subject: name(c.subject),
            issuer: name(c.issuer),
            validTo: c.valid_to ?? null,
            fingerprint: c.fingerprint256,
            isCa: !!c.ca,
            pem: `-----BEGIN CERTIFICATE-----\n${c.raw.toString('base64').replace(/(.{64})/g, '$1\n').trim()}\n-----END CERTIFICATE-----\n`,
          });
          c = c.issuerCertificate && c.issuerCertificate !== c ? c.issuerCertificate : undefined;
        }
        // host name check (Node skips it when the chain itself is not trusted)
        const altErr = cert && Object.keys(cert).length ? tls.checkServerIdentity(host, cert) : undefined;
        resolve({
          authorized: s.authorized && !altErr,
          error: s.authorizationError ? String(s.authorizationError) : altErr ? 'ERR_TLS_CERT_ALTNAME_INVALID' : null,
          subject: name(cert?.subject),
          issuer: name(cert?.issuer),
          validTo: cert?.valid_to ?? null,
          chain,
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

function target(source: Pick<VmSourceRow, 'kind' | 'config'>): { host: string; port: number; tls: boolean; ca?: string; verify: boolean } | null {
  try {
    switch (source.kind) {
      case 'ad': {
        const c = source.config as unknown as AdVmConfig;
        const u = new URL(c.url);
        const secure = u.protocol === 'ldaps:';
        return { host: u.hostname, port: Number(u.port) || (secure ? 636 : 389), tls: secure, ca: c.caPem, verify: c.tlsVerify !== false };
      }
      case 'azure':
        return { host: 'management.azure.com', port: 443, tls: true, verify: true };
      case 'manageengine': {
        const c = source.config as unknown as ManageEngineVmConfig;
        const u = new URL(c.baseUrl);
        return { host: u.hostname, port: Number(u.port) || (u.protocol === 'http:' ? 80 : 443), tls: u.protocol === 'https:', ca: c.caPem, verify: true };
      }
      case 'rubrik': {
        const c = source.config as unknown as RubrikVmConfig;
        const u = new URL(c.url);
        return { host: u.hostname, port: Number(u.port) || 443, tls: true, ca: c.caPem, verify: true };
      }
      case 'checkmk': {
        const c = source.config as unknown as CheckmkVmConfig;
        const u = new URL(c.url);
        return { host: u.hostname, port: Number(u.port) || 443, tls: true, ca: c.caPem, verify: true };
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
      const chainText = c.chain && c.chain.length > 1 ? `\nChain: ${c.chain.map((x) => x.subject ?? '?').join(' ← ')}` : '';
      if (c.authorized) add('tls', 'ok', `Certificate trusted${info ? ` (${info})` : ''}${chainText}`);
      else if (!t.verify) {
        const top = c.chain?.length ? ([...c.chain].reverse().find((x) => x.isCa) ?? c.chain[0]) : null;
        if (top && c.error !== 'ERR_TLS_CERT_ALTNAME_INVALID') result.trustOffer = { pem: top.pem, subject: top.subject, issuer: top.issuer, validTo: top.validTo, fingerprint: top.fingerprint, isCa: top.isCa };
        add('tls', 'warn', `Certificate not checked (switched off for this source): ${c.error ?? 'not trusted'}${info ? ` (${info})` : ''}`, 'The connection is encrypted, but anyone in between could pretend to be the server – prefer “Trust this certificate”');
      } else {
        const fixable = !!c.error && !['ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID'].includes(c.error);
        // offer the top of the chain the server sent: its issuing CA, or – if it only sends its own – the server certificate
        const top = fixable && c.chain?.length ? ([...c.chain].reverse().find((x) => x.isCa) ?? c.chain[0]) : null;
        result.trustOffer = top ? { pem: top.pem, subject: top.subject, issuer: top.issuer, validTo: top.validTo, fingerprint: top.fingerprint, isCa: top.isCa } : null;
        add(
          'tls',
          'failed',
          `Certificate not trusted: ${c.error ?? 'unknown reason'}${info ? ` (${info})` : ''}${chainText}`,
          top
            ? `Click “Trust this certificate” to trust ${top.subject ?? 'it'} (from then on encrypted and checked), or paste your CA certificate (PEM)${source.kind === 'ad' ? ' – or switch the certificate check off' : ''}`
            : networkHint({ code: c.error ?? '' }) ?? 'Paste the CA certificate (PEM) of the internal CA into the source',
        );
        skipRest(['auth', 'query', 'fields']);
        return result;
      }
    } catch (err) {
      add('tls', 'failed', `TLS handshake: ${(err as Error).message}`, networkHint(err) ?? (source.kind === 'ad' ? 'Is LDAPS (636) enabled on the domain controller? Otherwise use ldap:// (389).' : null));
      skipRest(['auth', 'query', 'fields']);
      return result;
    }
  } else if (source.kind === 'ad') add('tls', 'warn', 'Unencrypted connection (ldap://) – the password is sent in clear text', 'Use ldaps:// (636) when possible – with “Trust this certificate” no certificate has to be exported');
  else add('tls', 'skipped', 'Unencrypted connection (no TLS) – not recommended');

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
