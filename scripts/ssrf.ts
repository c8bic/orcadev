// scripts/ssrf.ts -- offline checks for the web_fetch guard (src/net.ts).
// The resolver is injected, so every case here runs without network access:
// literal addresses, DNS answers, and the rebinding sequence that matters.
// Run: npm run ssrf
import {
  assertPublicUrl,
  checkUrl,
  classifyIp,
  classifyIpv4,
  classifyIpv6,
  isNonCanonicalIpv4,
  safeFetch
} from '../src/net';
import type { IpKind, ResolvedHost } from '../src/net';

let failures = 0;

function check(name: string, ok: boolean, extra?: unknown): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra === undefined ? '' : ' :: ' + String(extra).slice(0, 160)}`);
}

function kindOf(actual: IpKind, expected: IpKind): boolean {
  return actual === expected;
}

const V4: Array<[string, IpKind]> = [
  ['8.8.8.8', 'public'],
  ['1.1.1.1', 'public'],
  ['127.0.0.1', 'loopback'],
  ['127.255.255.254', 'loopback'],
  ['10.0.0.1', 'private'],
  ['172.16.0.1', 'private'],
  ['172.31.255.255', 'private'],
  ['172.32.0.1', 'public'],
  ['192.168.1.1', 'private'],
  ['169.254.169.254', 'link-local'],
  ['100.64.0.1', 'cgnat'],
  ['100.127.255.255', 'cgnat'],
  ['100.128.0.1', 'public'],
  ['192.0.2.10', 'documentation'],
  ['198.51.100.7', 'documentation'],
  ['203.0.113.9', 'documentation'],
  ['198.18.0.1', 'reserved'],
  ['0.0.0.0', 'unspecified'],
  ['255.255.255.255', 'reserved'],
  ['224.0.0.1', 'multicast'],
  ['240.0.0.1', 'reserved'],
  ['999.1.1.1', 'invalid'],
  ['1.2.3', 'invalid']
];

const V6: Array<[string, IpKind]> = [
  ['2606:4700:4700::1111', 'public'],
  ['::1', 'loopback'],
  ['fd00::1', 'private'],
  ['fe80::1', 'link-local'],
  ['::', 'unspecified'],
  ['::ffff:127.0.0.1', 'loopback'],
  ['::ffff:169.254.169.254', 'link-local'],
  ['::ffff:10.0.0.1', 'private'],
  ['64:ff9b::a9fe:a9fe', 'link-local'],
  ['64:ff9b::808:808', 'public'],
  ['2002:7f00:0001::', 'loopback'],
  ['2002:a9fe:a9fe::', 'link-local'],
  ['2002:0808:0808::', 'public'],
  ['ff02::1', 'multicast']
];

const NON_CANONICAL = ['2130706433', '017700000001', '0x7f000001', '0x7f.0.0.1', '127.1', '127.0.1'];

const BLOCKED_URLS = [
  'file:///C:/Windows/win.ini',
  'ftp://example.com/file',
  'gopher://example.com/',
  'javascript:alert(1)',
  'http://user:pass@example.com/',
  'http://127.0.0.1/',
  'http://127.0.0.1:8080/admin',
  'http://localhost/',
  'http://localhost:3000/',
  'http://[::1]/',
  'http://169.254.169.254/latest/meta-data/',
  'http://10.0.0.5/',
  'http://192.168.0.1/',
  'http://metadata.google.internal/computeMetadata/v1/',
  'http://intranet/',
  'http://0x7f.0.0.1/',
  'http://[::ffff:169.254.169.254]/',
  'http://[2002:7f00:1::]/'
];

async function main(): Promise<void> {
  for (const [ip, expected] of V4) {
    check(`ipv4 ${ip} -> ${expected}`, kindOf(classifyIpv4(ip), expected), classifyIpv4(ip));
  }
  for (const [ip, expected] of V6) {
    check(`ipv6 ${ip} -> ${expected}`, kindOf(classifyIpv6(ip), expected), classifyIpv6(ip));
  }
  check('classifyIp routes v4 and v6', classifyIp('::1') === 'loopback' && classifyIp('8.8.8.8') === 'public');

  for (const host of NON_CANONICAL) {
    check(`non-canonical ${host} is rejected`, isNonCanonicalIpv4(host), isNonCanonicalIpv4(host));
  }
  check('a normal host is not flagged as non-canonical', !isNonCanonicalIpv4('example.com'));

  for (const url of BLOCKED_URLS) {
    let message = '';
    try {
      checkUrl(url);
    } catch (e: any) {
      message = String(e?.message ?? e);
    }
    check(`checkUrl rejects ${url}`, message.length > 0, message.slice(0, 100));
  }

  const allowed = ['https://example.com/docs', 'http://example.com/a?b=1#c', 'https://8.8.8.8/', 'http://example.com./'];
  for (const url of allowed) {
    let ok = true;
    try {
      checkUrl(url);
    } catch {
      ok = false;
    }
    check(`checkUrl allows ${url}`, ok);
  }

  let v6message = '';
  try {
    checkUrl('http://[::1]/');
  } catch (e: any) {
    v6message = String(e?.message ?? e);
  }
  check('an IPv6 literal is classified, not treated as a hostname', /loopback/.test(v6message), v6message);

  // --- DNS answers, including the rebinding case ---
  const resolver = (rows: ResolvedHost[]) => async () => rows;

  let ok = true;
  try {
    await assertPublicUrl('https://example.com/', resolver([{ address: '93.184.216.34', family: 4 }]));
  } catch (e: any) {
    ok = false;
    console.log('   unexpected:', e?.message);
  }
  check('assertPublicUrl accepts a public answer', ok);

  let literalNoDns = true;
  const explode = async (): Promise<ResolvedHost[]> => {
    literalNoDns = false;
    return [];
  };
  try {
    await assertPublicUrl('http://[2606:4700:4700::1111]/', explode);
  } catch (e: any) {
    literalNoDns = false;
    console.log('   unexpected:', e?.message);
  }
  check('a public IPv6 literal skips DNS entirely', literalNoDns);

  let rebinding = '';
  try {
    await assertPublicUrl('https://looks-public.example/', resolver([{ address: '169.254.169.254', family: 4 }]));
  } catch (e: any) {
    rebinding = String(e?.message ?? e);
  }
  check('public hostname resolving to link-local is blocked', /resolves to link-local/.test(rebinding), rebinding);

  let mixed = '';
  try {
    await assertPublicUrl(
      'https://partly-evil.example/',
      resolver([
        { address: '93.184.216.34', family: 4 },
        { address: '10.1.2.3', family: 4 }
      ])
    );
  } catch (e: any) {
    mixed = String(e?.message ?? e);
  }
  check('one private answer poisons the whole name', /resolves to private/.test(mixed), mixed);

  let empty = '';
  try {
    await assertPublicUrl('https://nowhere.example/', resolver([]));
  } catch (e: any) {
    empty = String(e?.message ?? e);
  }
  check('an empty DNS answer is an error, not a pass', /no addresses/.test(empty), empty);

  // --- safeFetch refuses before opening a socket ---
  let literal = '';
  try {
    await safeFetch('http://169.254.169.254/latest/meta-data/', { timeoutMs: 3000 });
  } catch (e: any) {
    literal = String(e?.message ?? e);
  }
  check('safeFetch refuses the metadata IP without connecting', /link-local|refusing/i.test(literal), literal.slice(0, 100));

  let pinned = '';
  try {
    await safeFetch('https://rebind.example/', {
      timeoutMs: 3000,
      resolve: async () => [{ address: '127.0.0.1', family: 4 }]
    });
  } catch (e: any) {
    pinned = String(e?.message ?? e);
  }
  check('safeFetch refuses a name that resolves to loopback', /loopback|refusing/i.test(pinned), pinned.slice(0, 100));

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

void main();
