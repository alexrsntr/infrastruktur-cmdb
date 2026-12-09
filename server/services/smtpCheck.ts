// "Check connection" for the e-mail server: resolves the SMTP host name and opens a TCP connection the way the app
// itself does, and reports what it sees (DNS servers, virtual network integration, greeting of the server). Errors
// such as "host name could not be resolved" usually come from the network setup of the App Service, which the
// administrator cannot see from inside the app otherwise.

import dns from 'node:dns';
import net from 'node:net';
import { readFile } from 'node:fs/promises';
import type { SmtpCheckResult } from '../../shared/notifications';

export interface SmtpCheckInput {
  host: string;
  port: number;
  /** optional DNS server (IP address) to ask directly */
  dnsServer?: string | null;
}

export interface SmtpCheckOptions {
  env?: NodeJS.ProcessEnv;
  resolvConf?: string;
  dnsTimeoutMs?: number;
  tcpTimeoutMs?: number;
  bannerTimeoutMs?: number;
}

const NOT_FOUND = new Set(['ENOTFOUND', 'ENODATA', 'NXDOMAIN']);
const NO_ANSWER = new Set(['EAI_AGAIN', 'ETIMEOUT', 'ETIMEDOUT', 'ECONNREFUSED', 'ESERVFAIL', 'EREFUSED', 'ECONNRESET']);

const since = (start: number) => Math.round(performance.now() - start);

function withTimeout<T>(p: Promise<T>, ms: number, code: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = setTimeout(() => reject(Object.assign(new Error(`No answer within ${ms / 1000} s`), { code })), ms);
    p.then(
      (v) => (clearTimeout(t), resolve(v)),
      (e) => (clearTimeout(t), reject(e)),
    );
  });
}

function dnsMessage(code: string | null, host: string, server?: string): string {
  const who = server ? `The DNS server ${server}` : 'The DNS server of the app';
  if (code && NOT_FOUND.has(code)) return `${who} answered, but does not know ${host}.`;
  if (code === 'ESERVFAIL') return `${who} could not answer the query for ${host} (server failure, e.g. it cannot forward the query).`;
  if (code && NO_ANSWER.has(code)) return `${who} did not answer (${code}) – it is not reachable from the app or timed out.`;
  return `${host} could not be resolved${code ? ` (${code})` : ''}.`;
}

function tcpMessage(code: string | null, target: string): string {
  switch (code) {
    case 'ETIMEDOUT':
      return `No connection to ${target} – the packets get no answer (firewall, network security group, missing route or peering).`;
    case 'ECONNREFUSED':
      return `${target} refused the connection – no service on this port, or the server rejects the app's address.`;
    case 'EHOSTUNREACH':
    case 'ENETUNREACH':
      return `${target} is not reachable from the app (no route).`;
    case 'ECONNRESET':
      return `${target} closed the connection right away – the server or a firewall rejects the app's address.`;
    default:
      return `No connection to ${target}${code ? ` (${code})` : ''}.`;
  }
}

/** Name servers and search domains from /etc/resolv.conf */
export function parseResolvConf(text: string): { servers: string[]; search: string[] } {
  const servers: string[] = [];
  const search: string[] = [];
  for (const line of text.split('\n')) {
    const [key, ...values] = line.trim().split(/\s+/);
    if (key === 'nameserver' && values[0]) servers.push(values[0]);
    if (key === 'search' || key === 'domain') search.push(...values);
  }
  return { servers, search: [...new Set(search)] };
}

async function lookupStep(host: string, timeoutMs: number): Promise<SmtpCheckResult['dns']> {
  if (net.isIP(host)) return { status: 'skipped', ms: null, code: null, message: `${host} is an IP address – nothing to resolve.`, addresses: [host] };
  const start = performance.now();
  try {
    const found = await withTimeout(dns.promises.lookup(host, { all: true }), timeoutMs, 'ETIMEOUT');
    const addresses = [...new Set(found.map((a) => a.address))];
    return { status: 'ok', ms: since(start), code: null, message: `${host} → ${addresses.join(', ')}`, addresses };
  } catch (err) {
    const code = (err as { code?: string }).code ?? null;
    return { status: 'failed', ms: since(start), code, message: dnsMessage(code, host), addresses: [] };
  }
}

async function serverStep(host: string, server: string, timeoutMs: number): Promise<NonNullable<SmtpCheckResult['dnsServer']>> {
  const start = performance.now();
  const resolver = new dns.promises.Resolver({ timeout: Math.min(timeoutMs, 4000), tries: 2 });
  try {
    resolver.setServers([server]);
    const addresses = await withTimeout(resolver.resolve4(host), timeoutMs, 'ETIMEOUT');
    return { status: 'ok', ms: since(start), code: null, server, message: `${server} knows ${host} → ${addresses.join(', ')}`, addresses };
  } catch (err) {
    const code = (err as { code?: string }).code ?? null;
    return { status: 'failed', ms: since(start), code, server, message: dnsMessage(code, host, server), addresses: [] };
  } finally {
    resolver.cancel();
  }
}

/** Opens a TCP connection and reads the first line the server sends (the SMTP greeting, e.g. "220 relay ESMTP"). */
function tcpStep(address: string, port: number, connectMs: number, bannerMs: number): Promise<SmtpCheckResult['tcp']> {
  const target = `${address}:${port}`;
  return new Promise((resolve) => {
    const start = performance.now();
    let connectedAfter: number | null = null;
    let banner = '';
    let done = false;
    const socket = net.connect({ host: address, port });
    const finish = (result: SmtpCheckResult['tcp']) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (result.status === 'ok' && result.banner?.startsWith('220')) socket.end('QUIT\r\n');
      else socket.destroy();
      resolve(result);
    };
    const ok = () => {
      const line = banner.split(/\r?\n/)[0].trim().slice(0, 300) || null;
      finish({
        status: 'ok',
        ms: connectedAfter,
        code: null,
        address,
        banner: line,
        message: line ? `Connected to ${target}, the server says: ${line}` : `Connected to ${target} (no greeting – normal for SSL/TLS on port 465).`,
      });
    };
    let timer = setTimeout(() => finish({ status: 'failed', ms: since(start), code: 'ETIMEDOUT', address, banner: null, message: tcpMessage('ETIMEDOUT', target) }), connectMs);
    socket.once('connect', () => {
      connectedAfter = since(start);
      clearTimeout(timer);
      timer = setTimeout(ok, bannerMs);
    });
    socket.on('data', (chunk: Buffer) => {
      banner += chunk.toString('utf8');
      if (banner.includes('\n') || banner.length > 1024) ok();
    });
    socket.on('error', (err: Error & { code?: string }) => {
      if (connectedAfter !== null) return ok();
      const code = err.code ?? null;
      finish({ status: 'failed', ms: since(start), code, address, banner: null, message: tcpMessage(code, target) });
    });
    socket.once('close', () => {
      if (connectedAfter !== null) ok();
    });
  });
}

function hints(r: Omit<SmtpCheckResult, 'hints'>): string[] {
  const out: string[] = [];
  const { environment: env, dns: d, dnsServer: ds, tcp } = r;
  const domain = r.host.split('.').slice(-2).join('.');
  if (d.status === 'failed') {
    if (env.azure && !env.vnetIp)
      out.push(
        'The app reports no virtual network integration for outgoing traffic (WEBSITE_PRIVATE_IP is not set). A private endpoint only covers incoming traffic: enable Networking → Outbound traffic → Virtual network integration with a subnet that reaches your network.',
      );
    if (ds?.status === 'ok')
      out.push(
        `${ds.server} knows the name, but the app does not ask it. Set it as DNS server of the virtual network (Virtual network → DNS servers → Custom) or as app setting WEBSITE_DNS_SERVER, then restart the web app.`,
      );
    else if (ds?.status === 'failed' && ds.code && NO_ANSWER.has(ds.code))
      out.push(
        `${ds.server} cannot be reached from the app: the integration subnet needs a route to it (peering to the hub, VPN / ExpressRoute) and port 53 (UDP and TCP) must be open in network security groups and firewalls.`,
      );
    else if (ds?.status === 'failed' && ds.code && NOT_FOUND.has(ds.code)) out.push(`${ds.server} does not know ${r.host} either – check the host name.`);
    else if (!ds && d.code && NOT_FOUND.has(d.code))
      out.push(
        `The DNS server the app uses does not know ${r.host}. Use your internal DNS servers: set them in the virtual network (DNS servers → Custom) or as app setting WEBSITE_DNS_SERVER, or forward ${domain} with an Azure DNS Private Resolver – then restart the web app. Enter an internal DNS server above to test it directly.`,
      );
    else if (!ds) out.push('Enter one of your internal DNS servers above to test whether the app can reach it.');
  }
  if (tcp.status === 'failed' && tcp.code === 'ETIMEDOUT')
    out.push(
      `Allow TCP ${r.port} from ${env.vnetIp ? `the integration subnet (the app has ${env.vnetIp})` : "the app's outbound addresses"} to the server in firewalls and network security groups, and on the relay itself.`,
    );
  if (tcp.status === 'ok' && tcp.banner && !tcp.banner.startsWith('220')) out.push('The server does not greet like an SMTP server (expected "220 …") – check host and port.');
  if (tcp.status === 'ok' && d.status !== 'failed') out.push('The network path works. If sending still fails, the message shown by "Send" comes from the SMTP server itself (relay permissions, sender address, TLS).');
  return out;
}

export async function checkSmtpConnection(input: SmtpCheckInput, opts: SmtpCheckOptions = {}): Promise<SmtpCheckResult> {
  const env = opts.env ?? process.env;
  const dnsTimeout = opts.dnsTimeoutMs ?? 8000;
  const resolvConf = await readFile(opts.resolvConf ?? '/etc/resolv.conf', 'utf8').catch(() => '');
  const conf = parseResolvConf(resolvConf);
  const environment: SmtpCheckResult['environment'] = {
    azure: !!env.WEBSITE_SITE_NAME,
    vnetIp: env.WEBSITE_PRIVATE_IP || null,
    dnsServerSetting: [env.WEBSITE_DNS_SERVER, env.WEBSITE_DNS_ALT_SERVER].filter((v): v is string => !!v),
    resolvers: conf.servers.length ? conf.servers : dns.getServers(),
    searchDomains: conf.search,
  };
  const [lookup, server] = await Promise.all([
    lookupStep(input.host, dnsTimeout),
    input.dnsServer && !net.isIP(input.host) ? serverStep(input.host, input.dnsServer, dnsTimeout) : Promise.resolve(null),
  ]);
  // connect to what the app resolves; if only the given DNS server knows the name, try its address to test the route
  const address = lookup.addresses[0] ?? server?.addresses[0] ?? null;
  const tcp: SmtpCheckResult['tcp'] = address
    ? await tcpStep(address, input.port, opts.tcpTimeoutMs ?? 8000, opts.bannerTimeoutMs ?? 4000)
    : { status: 'skipped', ms: null, code: null, address: null, banner: null, message: 'Skipped – the host name could not be resolved.' };
  if (address && lookup.status === 'failed' && tcp.status === 'ok') tcp.message += ` (address from ${server!.server})`;
  const result = { host: input.host, port: input.port, environment, dns: lookup, dnsServer: server, tcp };
  return { ...result, hints: hints(result) };
}

