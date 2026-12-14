import { Client } from 'ldapts';
import type { AdVmConfig, VmFinding } from '../../../shared/vms';
import { collectAd, type LdapClientLike, type LdapFactory } from '../../discovery/ad';
import { tlsTrustOptions, VmSourceError } from '../http';
import { ago, daysAgo, fmtDay, type CollectOptions, type CollectResult } from './types';

/** LDAP client: ldaps:// with the stored certificates (or, chosen explicitly, without checking), ldap:// unencrypted */
export const vmLdapFactory = (caPem?: string, verify = true): LdapFactory => (cfg) =>
  new Client({
    url: cfg.url,
    timeout: 30_000,
    connectTimeout: 10_000,
    tlsOptions: cfg.url.toLowerCase().startsWith('ldaps:') ? tlsTrustOptions(caPem, verify) : undefined,
  }) as unknown as LdapClientLike;

/** "CN=MUCVMSQL02,OU=Servers,OU=MUC,DC=corp,DC=example,DC=com" → "Servers › MUC" (top level first: "MUC › Servers") */
export function ouPath(dn: string | null | undefined): string | null {
  if (!dn) return null;
  const ous = dn
    .split(/,(?=(?:OU|CN|DC)=)/i)
    .slice(1)
    .filter((p) => /^OU=/i.test(p))
    .map((p) => p.slice(3));
  return ous.length ? ous.reverse().join(' › ') : null;
}

export function ldapHint(err: unknown): string | null {
  const e = err as { code?: number | string; message?: string; name?: string };
  const msg = `${e?.name ?? ''} ${e?.message ?? ''}`;
  if (e?.code === 49 || /InvalidCredentials|52e/i.test(msg)) return 'Bind DN or password is wrong (use the full DN, e.g. CN=svc-cmdb,OU=Service,DC=corp,DC=example,DC=com, or svc-cmdb@corp.example.com)';
  if (e?.code === 32 || /NoSuchObject/i.test(msg)) return 'The base DN does not exist – e.g. DC=corp,DC=example,DC=com';
  if (e?.code === 8 || /strongerAuthRequired|StrongerAuthRequired|00002028/i.test(msg))
    return 'The domain controller requires a signed / encrypted connection for this sign-in – use ldaps:// (port 636)';
  if (/certificate|self.signed|unable to verify|unable to get/i.test(msg)) return 'The domain controller certificate is not trusted – use “Check connection” → “Trust this certificate”, or paste the CA certificate (PEM)';
  if (/ECONNRESET|socket hang up/i.test(msg)) return 'The connection was reset – is LDAPS (port 636) enabled on the domain controller?';
  return null;
}

export async function collectAdVms(cfg: AdVmConfig, opts: CollectOptions): Promise<CollectResult> {
  const factory = opts.deps.ldapFactory ?? vmLdapFactory(cfg.caPem, cfg.tlsVerify !== false);
  let result: Awaited<ReturnType<typeof collectAd>>;
  try {
    result = await collectAd({ url: cfg.url, baseDn: cfg.baseDn, bindDn: cfg.bindDn, serversOnly: cfg.serversOnly, tlsInsecure: false }, { bindPassword: opts.secrets.bindPassword }, factory);
  } catch (err) {
    const hint = ldapHint(err);
    const e = err as { code?: number | string; name?: string; message?: string };
    const isAuth = e?.code === 49 || /InvalidCredentials|data 52e|bind/i.test(`${e?.name ?? ''} ${e?.message ?? ''}`);
    throw new VmSourceError(`Active Directory: ${e?.message ?? String(err)}`, isAuth ? 'auth' : 'query', hint);
  }
  const stale = opts.settings.staleDays;
  const found: VmFinding[] = result.found.map((d) => {
    const logonDays = daysAgo(d.last_logon);
    const outdated = logonDays === null || logonDays > stale;
    const domain = d.fqdn?.includes('.') ? d.fqdn.slice(d.fqdn.indexOf('.') + 1) : null;
    return {
      key: d.key,
      name: (d.name ?? '').toUpperCase(),
      category: 'ad',
      fqdn: d.fqdn ?? null,
      os: d.os ?? null,
      virtual: null,
      last_activity: d.last_logon ?? null,
      health: outdated ? 'warn' : 'ok',
      stale: outdated,
      health_note: outdated ? (d.last_logon ? `Last logon ${ago(d.last_logon)}` : 'Never logged on') : null,
      facts: [
        ['OU', ouPath(d.dn) ?? '–'],
        ['Operating system', d.os ?? '–'],
        ['Last logon', d.last_logon ? `${fmtDay(d.last_logon)} (${ago(d.last_logon)})` : 'never'],
        ['Domain', domain ?? '–'],
      ],
      raw: { dn: d.dn, dNSHostName: d.fqdn, operatingSystem: d.os, lastLogonTimestamp: d.last_logon, description: d.description },
    };
  });
  if (!found.length) return { found, warnings: ['Active Directory: no computer objects found – check the search base and the rights of the account'], partial: true };
  return { found: opts.probe ? found.slice(0, 50) : found, warnings: [] };
}
