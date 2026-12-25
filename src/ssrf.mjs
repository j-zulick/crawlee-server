// Outbound URL guard. Every start URL, every enqueued URL and every final (post-redirect)
// URL goes through checkUrl(). The container's egress firewall is the second layer.

import { lookup } from 'node:dns/promises';
import net from 'node:net';

const V4_BLOCKS = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15],
  ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 4], ['240.0.0.0', 4],
];
const v4int = ip => ip.split('.').reduce((a, o) => (a << 8) + Number(o), 0) >>> 0;
const inV4 = (ip, [base, bits]) => bits === 0 || (v4int(ip) >>> (32 - bits)) === (v4int(base) >>> (32 - bits));

// IPv4-mapped (::ffff:a.b.c.d) and IPv4-compatible (::a.b.c.d) addresses, in dotted or hex form.
// WHATWG URL rewrites [::ffff:127.0.0.1] to [::ffff:7f00:1], so the hex form must be caught too.
function embeddedV4(s) {
  let head = s, tail = [];
  const dotted = s.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (dotted) { head = dotted[1] + '0:0'; tail = dotted[2].split('.').map(Number); }
  const [l, r = ''] = head.split('::');
  const left = l ? l.split(':') : [], right = r ? r.split(':') : [];
  const groups = head.includes('::') ? [...left, ...Array(8 - left.length - right.length).fill('0'), ...right] : left;
  if (groups.length !== 8) return null;
  const n = groups.map(g => parseInt(g || '0', 16));
  if (n.slice(0, 5).some(x => x !== 0) || (n[5] !== 0xffff && n[5] !== 0)) return null;
  if (!tail.length && n[5] === 0 && n[6] === 0 && n[7] <= 1) return null; // :: and ::1 (hex only) are handled below
  const b = tail.length ? tail : [n[6] >> 8, n[6] & 255, n[7] >> 8, n[7] & 255];
  return b.join('.');
}

export function isPrivateIp(ip) {
  if (net.isIPv4(ip)) return V4_BLOCKS.some(b => inV4(ip, b));
  if (net.isIPv6(ip)) {
    const s = ip.toLowerCase();
    const v4 = embeddedV4(s);
    if (v4) return isPrivateIp(v4);
    return s === '::' || s === '::1' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s) || /^ff/.test(s) || s.startsWith('64:ff9b:') || s.startsWith('2001:db8');
  }
  return true;
}

export class UrlRefused extends Error { constructor(reason) { super(reason); this.name = 'UrlRefused'; this.reason = reason; } }

// policy: { allowPrivateHosts: Set<string> } — hostnames (e.g. a test fixture) exempt from the IP check.
// policy.resolver replaces the DNS lookup in tests.
export async function checkUrl(raw, policy = {}, resolver = policy.resolver ?? lookup) {
  let u;
  try { u = new URL(raw); } catch { throw new UrlRefused('invalid_url'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new UrlRefused('scheme_not_allowed');
  if (u.username || u.password) throw new UrlRefused('credentials_in_url');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const allow = policy.allowPrivateHosts || new Set();
  if (allow.has(host)) return u;
  if (u.port && !['80', '443'].includes(u.port)) throw new UrlRefused('port_not_allowed');
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) throw new UrlRefused('private_host');
  const addrs = net.isIP(host) ? [{ address: host }] : await resolver(host, { all: true, verbatim: true }).catch(() => { throw new UrlRefused('dns_failed'); });
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) throw new UrlRefused('private_address');
  return u;
}
