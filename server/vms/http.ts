import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import type { VmCertInfo } from '../../shared/vms';

/** Minimal HTTP client for the VM connectors – replaceable in tests (no network there). */
export interface HttpRequest {
  url: string;
  method?: 'GET' | 'POST';
  headers?: Record<string, string>;
  body?: string;
  /** PEM of an internal CA (added to the public root certificates) */
  ca?: string;
  timeoutMs?: number;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
}

export type HttpClient = (req: HttpRequest) => Promise<HttpResponse>;

const MAX_BYTES = 64 * 1024 * 1024;

/** node:https with an optional extra CA. Honours HTTPS_PROXY when Node runs with NODE_USE_ENV_PROXY=1. */
export const defaultHttp: HttpClient = (req) =>
  new Promise((resolve, reject) => {
    const url = new URL(req.url);
    const lib = url.protocol === 'http:' ? http : https;
    const r = lib.request(
      url,
      {
        method: req.method ?? 'GET',
        headers: { accept: 'application/json', 'user-agent': 'infrastruktur-cmdb', ...req.headers },
        ...(url.protocol === 'https:' ? tlsTrustOptions(req.ca) : {}),
        timeout: req.timeoutMs ?? 30_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          size += c.length;
          if (size > MAX_BYTES) {
            r.destroy(new Error('Response too large'));
            return;
          }
          chunks.push(c);
        });
        res.on('end', () => {
          const headers: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers[k] = Array.isArray(v) ? v.join(', ') : v;
          resolve({ status: res.statusCode ?? 0, headers, text: Buffer.concat(chunks).toString('utf8') });
        });
        res.on('error', reject);
      },
    );
    r.on('timeout', () => r.destroy(Object.assign(new Error(`No answer from ${url.host} within ${Math.round((req.timeoutMs ?? 30_000) / 1000)} s`), { code: 'ETIMEDOUT' })));
    r.on('error', reject);
    if (req.body) r.write(req.body);
    r.end();
  });

/**
 * TLS options for a source: the public root certificates plus the certificates stored with the source.
 * allowPartialTrustChain: a stored intermediate CA (or the server certificate itself, taken over with
 * "Trust this certificate") is enough – the root CA is not needed. Host name and expiry are still checked.
 * verify = false accepts any certificate (Active Directory only, chosen explicitly).
 */
export function tlsTrustOptions(caPem?: string | null, verify = true): { rejectUnauthorized: boolean; ca?: string[]; allowPartialTrustChain?: boolean } {
  return {
    rejectUnauthorized: verify,
    ...(caPem?.trim() ? { ca: [...tls.rootCertificates, caPem], allowPartialTrustChain: true } : {}),
  };
}

/** The certificates of a PEM text (several blocks allowed) – unreadable blocks are skipped */
export function certInfos(pem: string | null | undefined): VmCertInfo[] {
  const blocks = (pem ?? '').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? [];
  const out: VmCertInfo[] = [];
  for (const b of blocks) {
    try {
      const c = new crypto.X509Certificate(b);
      out.push({ subject: cnOf(c.subject), issuer: cnOf(c.issuer), validTo: c.validTo, fingerprint: c.fingerprint256, isCa: c.ca });
    } catch {
      /* not a certificate */
    }
  }
  return out;
}

/** "C=DE\nO=Example\nCN=Example Sub CA 1" → "Example Sub CA 1" */
function cnOf(dn: string): string | null {
  const cn = dn.split(/\n|,\s*/).find((p) => p.startsWith('CN='));
  return cn ? cn.slice(3) : dn.split(/\n/).pop() ?? null;
}

/** A failed request with the step it belongs to and a hint what to do */
export class VmSourceError extends Error {
  constructor(
    message: string,
    public step: 'auth' | 'query',
    public hint: string | null = null,
    public status: number | null = null,
  ) {
    super(message);
  }
}

/** Short, secret-free excerpt of a response body for error messages */
export function excerpt(text: string, max = 300): string {
  const s = text
    .replace(/"(access_token|refresh_token|client_secret|token|password)"\s*:\s*"[^"]*"/gi, '"$1":"***"')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

export function parseJson<T>(res: HttpResponse, what: string): T {
  try {
    return JSON.parse(res.text) as T;
  } catch {
    throw new VmSourceError(`${what}: the answer is not JSON (HTTP ${res.status}): ${excerpt(res.text, 160)}`, 'query', 'Check the URL – it probably points to a web page instead of the API', res.status);
  }
}

/** Network error → human readable hint */
export function networkHint(err: unknown): string | null {
  const e = err as { code?: string; message?: string };
  const code = e?.code ?? '';
  const msg = e?.message ?? '';
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return 'The host name cannot be resolved – check the name and the DNS servers of the network (in Azure: the VNet DNS must resolve on-premises names)';
  if (code === 'ECONNREFUSED') return 'The server refuses the connection – wrong port, or the service is not running';
  if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || /timed? ?out|No answer/i.test(msg)) return 'No answer – a firewall / NSG blocks the connection or the route through VPN / ExpressRoute is missing';
  if (code === 'ECONNRESET') return 'The connection was closed by the other side – often a TLS or firewall inspection problem';
  if (['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'DEPTH_ZERO_SELF_SIGNED_CERT'].includes(code))
    return 'The certificate is not publicly trusted: issued by an internal CA, or a firewall / proxy inspects TLS – paste that CA certificate (PEM) into the source settings';
  if (code === 'CERT_HAS_EXPIRED') return 'The server certificate has expired';
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') return 'The certificate does not match the host name – use the name that is in the certificate';
  return null;
}
