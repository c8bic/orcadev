// net.ts -- the fetch guard (TT-21). web_fetch is the only outbound socket the
// extension opens on its own behalf, so it validates hard: scheme, credentials,
// literal IPs, resolved IPs, and every redirect hop.
//
// The resolver is injectable so scripts/ssrf.ts can test 40 addresses with no
// network at all, including DNS-rebinding sequences.
import * as dns from 'dns';
import * as net from 'net';
import { Agent, ProxyAgent, fetch as undiciFetch } from 'undici';

export type IpKind =
  | 'public'
  | 'loopback'
  | 'private'
  | 'link-local'
  | 'cgnat'
  | 'multicast'
  | 'reserved'
  | 'documentation'
  | 'unspecified'
  | 'invalid';

function octets(ip: string): number[] | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  const out: number[] = [];
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return undefined;
    const n = Number(p);
    if (n > 255) return undefined;
    out.push(n);
  }
  return out;
}

/** Classifies a dotted-quad IPv4 address. */
export function classifyIpv4(ip: string): IpKind {
  const o = octets(ip);
  if (!o) return 'invalid';
  const [a, b, c] = o;
  if (a === 0) return 'unspecified';
  if (a === 127) return 'loopback';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'cgnat';
  if (a === 169 && b === 254) return 'link-local';
  if (a === 192 && b === 0 && c === 0) return 'reserved';
  if (a === 192 && b === 0 && c === 2) return 'documentation';
  if (a === 198 && (b === 18 || b === 19)) return 'reserved';
  if (a === 198 && b === 51 && c === 100) return 'documentation';
  if (a === 203 && b === 0 && c === 113) return 'documentation';
  if (a === 255 && b === 255 && c === 255) return 'reserved';
  if (a >= 224 && a <= 239) return 'multicast';
  if (a >= 240) return 'reserved';
  return 'public';
}

/** Expands an IPv6 literal into eight 16-bit groups, or undefined. */
function groups6(ip: string): number[] | undefined {
  let text = ip.trim().toLowerCase();
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (!net.isIPv6(text)) return undefined;

  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parse = (part: string): number[] | undefined => {
    if (!part) return [];
    const out: number[] = [];
    for (const g of part.split(':')) {
      if (!g) return undefined;
      if (g.includes('.')) {
        const v4 = octets(g);
        if (!v4) return undefined;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
        out.push(parseInt(g, 16));
      }
    }
    return out;
  };
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !tail) return undefined;
  if (halves.length === 1) return head.length === 8 ? head : undefined;
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return undefined;
  return [...head, ...new Array(fill).fill(0), ...tail];
}

/** Classifies an IPv6 literal, including v4-mapped and NAT64 forms. */
export function classifyIpv6(ip: string): IpKind {
  const g = groups6(ip);
  if (!g) return 'invalid';
  const zeroUntil = (n: number) => g.slice(0, n).every((x) => x === 0);

  if (g.every((x) => x === 0)) return 'unspecified';
  if (zeroUntil(7) && g[7] === 1) return 'loopback';

  // ::ffff:a.b.c.d and ::a.b.c.d keep an IPv4 target inside an IPv6 literal.
  if (zeroUntil(5) && (g[5] === 0xffff || g[5] === 0)) {
    const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    return classifyIpv4(v4);
  }
  // 64:ff9b::/96 (NAT64) maps to IPv4 too.
  if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
    const v4 = `${g[6] >> 8}.${g[6] & 255}.${g[7] >> 8}.${g[7] & 255}`;
    return classifyIpv4(v4);
  }
  // 2002::/16 (6to4) carries the IPv4 address in groups 1-2, so
  // 2002:7f00:1:: is 127.0.0.1 wearing a hat.
  if (g[0] === 0x2002) {
    const v4 = `${g[1] >> 8}.${g[1] & 255}.${g[2] >> 8}.${g[2] & 255}`;
    return classifyIpv4(v4);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return 'private'; // fc00::/7 unique local
  if ((g[0] & 0xffc0) === 0xfe80) return 'link-local'; // fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return 'multicast'; // ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return 'documentation';
  if (g[0] === 0x2001 && g[1] === 0x0000) return 'reserved'; // Teredo
  if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return 'reserved';
  return 'public';
}

export function classifyIp(ip: string): IpKind {
  const text = ip.trim();
  if (!text) return 'invalid';
  if (net.isIPv4(text)) return classifyIpv4(text);
  if (net.isIPv6(text)) return classifyIpv6(text);
  return 'invalid';
}

export function isIpLiteral(host: string): boolean {
  return net.isIP(host) !== 0;
}

/**
 * Some tools emit non-canonical IPv4 forms (2130706433, 0x7f000001, 0177.0.0.1,
 * 0x7f.0.0.1). They resolve to a real address, so they are never accepted.
 */
export function isNonCanonicalIpv4(host: string): boolean {
  if (!host || isIpLiteral(host)) return false;
  if (/^\d{4,}$/.test(host)) return true; // decimal
  if (/^0x[0-9a-f]+$/i.test(host)) return true; // hex
  if (/^0[0-7]+(\.[0-7]+)*$/.test(host)) return true; // octal
  if (/^\d+\.\d+$/.test(host) || /^\d+\.\d+\.\d+$/.test(host)) return true; // 127.1
  const parts = host.split('.');
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(0x[0-9a-f]+|\d+)$/i.test(p))) {
    if (parts.some((p) => /^0x/i.test(p) || /^0\d/.test(p))) return true; // 0x7f.0.0.1, 0177.0.0.1
  }
  return false;
}

/** URL hostname without IPv6 brackets or the root-dot suffix, lowercased. */
function bareHost(url: URL): string {
  return url.hostname
    .replace(/^\[/, '')
    .replace(/\]$/, '')
    .replace(/\.$/, '')
    .toLowerCase();
}

export interface ResolvedHost {
  address: string;
  family: number;
}

export type Resolver = (host: string) => Promise<ResolvedHost[]>;

/** Real DNS, used unless a test injects its own table. */
export const systemResolver: Resolver = async (host) => {
  const rows = await dns.promises.lookup(host, { all: true, verbatim: true });
  return rows.map((r) => ({ address: r.address, family: r.family }));
};

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'kubernetes.default'
]);

const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.intranet', '.lan', '.home.arpa', '.onion'];

/**
 * Structural validation: scheme, credentials, host shape, literal IPs and
 * intranet names. Throws with a message the model can act on.
 */
export function checkUrl(raw: string): URL {
  const text = String(raw ?? '').trim();
  if (!text) throw new Error('url is required');
  if (text.length > 2048) throw new Error('url is too long');

  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new Error(`not a valid URL: ${text}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`only http(s) URLs are allowed, got ${url.protocol.replace(':', '')}`);
  }
  if (url.username || url.password) throw new Error('URLs with embedded credentials are not allowed');

  const host = bareHost(url);
  if (!host) throw new Error('the URL has no host');

  if (host.normalize('NFKC') !== host) throw new Error(`host has unusual unicode characters: ${host}`);
  if (isNonCanonicalIpv4(host)) throw new Error(`non-canonical IP form is not allowed: ${host}`);

  if (isIpLiteral(host)) {
    const kind = classifyIp(host);
    if (kind !== 'public') throw new Error(`refusing to fetch ${host}: ${kind} address`);
    return url;
  }
  if (BLOCKED_HOSTS.has(host) || BLOCKED_SUFFIXES.some((s) => host.endsWith(s))) {
    throw new Error(`refusing to fetch a local or intranet host: ${host}`);
  }
  if (!host.includes('.')) throw new Error(`refusing to fetch a single-label host: ${host}`);
  return url;
}

/**
 * Structural check plus DNS check: every address the name resolves to must be
 * public. A public-looking name that resolves to 127.0.0.1 is exactly the SSRF
 * this blocks.
 */
export async function assertPublicUrl(raw: string, resolve: Resolver = systemResolver): Promise<URL> {
  const url = checkUrl(raw);
  const host = bareHost(url);
  if (isIpLiteral(host)) return url;

  let rows: ResolvedHost[];
  try {
    rows = await resolve(host);
  } catch (e: any) {
    throw new Error(`cannot resolve ${host}: ${e?.code || e?.message || 'DNS error'}`);
  }
  if (!rows.length) throw new Error(`cannot resolve ${host}: no addresses`);
  for (const r of rows) {
    const kind = classifyIp(r.address);
    if (kind !== 'public') throw new Error(`refusing to fetch ${host}: it resolves to ${kind} ${r.address}`);
  }
  return url;
}

export interface FetchOptions {
  proxy?: string;
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  resolve?: Resolver;
  signal?: AbortSignal;
}

export interface FetchResult {
  status: number;
  statusText: string;
  text: string;
  finalUrl: string;
  truncated: boolean;
}

/**
 * The only place web_fetch touches the network. Redirects are followed by hand
 * so every hop is re-validated, and the socket is pinned to the address that was
 * checked: a name that flips to 169.254.169.254 on the second lookup never gets
 * connected to (DNS rebinding).
 */
export async function safeFetch(raw: string, options: FetchOptions = {}): Promise<FetchResult> {
  const resolve = options.resolve ?? systemResolver;
  const maxRedirects = options.maxRedirects ?? 5;
  const maxBytes = options.maxBytes ?? 1_000_000;
  const timeoutMs = options.timeoutMs ?? 20_000;

  const timeout = new AbortController();
  const timer = setTimeout(() => timeout.abort(), timeoutMs);
  const onAbort = () => timeout.abort();
  options.signal?.addEventListener('abort', onAbort);

  try {
    let current = String(raw ?? '').trim();
    for (let hop = 0; hop <= maxRedirects; hop++) {
      const url = await assertPublicUrl(current, resolve);
      const host = bareHost(url);
      const rows = isIpLiteral(host) ? [{ address: host, family: net.isIP(host) }] : await resolve(host);
      const pinned = rows[0];
      if (!pinned) throw new Error(`cannot resolve ${host}`);

      const dispatcher = options.proxy
        ? new ProxyAgent(options.proxy)
        : new Agent({
            connect: {
              // Pin the socket to the validated address; never re-resolve.
              lookup: (_name: string, _opts: unknown, cb: any) => cb(null, pinned.address, pinned.family)
            } as any
          });

      try {
        const res = await undiciFetch(url, {
          redirect: 'manual',
          dispatcher,
          signal: timeout.signal as any,
          headers: { 'user-agent': 'OrcaDev/0.4', accept: 'text/html,text/plain,*/*' }
        } as any);

        if (res.status >= 300 && res.status < 400) {
          const location = res.headers.get('location');
          if (!location) {
            return { status: res.status, statusText: res.statusText, text: '', finalUrl: url.href, truncated: false };
          }
          current = new URL(location, url).href;
          continue;
        }

        const { text, truncated } = await readCapped(res, maxBytes);
        return { status: res.status, statusText: res.statusText, text, finalUrl: url.href, truncated };
      } finally {
        void (dispatcher as any).close?.();
      }
    }
    throw new Error(`too many redirects (more than ${maxRedirects})`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

async function readCapped(res: any, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const reader = res.body?.getReader?.();
  if (!reader) {
    const text = String(await res.text());
    return { text: text.slice(0, maxBytes), truncated: text.length > maxBytes };
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    const room = maxBytes - total;
    if (value.byteLength >= room) {
      chunks.push(value.subarray(0, room));
      total += room;
      truncated = true;
      await reader.cancel().catch(() => undefined);
      break;
    }
    chunks.push(value);
    total += value.byteLength;
  }
  return { text: Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8'), truncated };
}
