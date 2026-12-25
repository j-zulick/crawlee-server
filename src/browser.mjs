// Browser mode (render=browser): Crawlee's PlaywrightCrawler with Chromium, emulating one device per crawl.
//
// Off unless CRAWL_BROWSER=true. The light image has no Chromium; the browser image (tag suffix -browser) does.
// Playwright and @crawlee/playwright are imported only when a browser crawl runs, so the light image never loads them.
//
// Address guard, in three layers:
//   1. Connect time. Chromium sends ALL its traffic (loopback included) through a guard proxy in this process. The proxy
//      checks every host and port before it connects, including redirect hops and WebSocket tunnels, and resolves DNS
//      itself, connecting only to the address it vetted (no DNS-rebinding gap). A refused connection never happens.
//   2. Before each request: page.route() runs checkUrl() and aborts refused requests (counted; the page is kept).
//   3. After the load: every URL the browser requested, including each redirect hop, is checked again; any non-public
//      hop refuses the whole page (no record, no capture), as SerpVet's Camoufox reader does.
// Peer addresses (response.serverAddr()) are not used: Chromium always reports the proxy it connected through.
// WebSockets are closed, service workers are blocked (so route() sees every request) and WebRTC is limited to proxied
// UDP, so none of them can reach around the guard.
import { lookup } from 'node:dns';
import net from 'node:net';
import { checkUrl, isPrivateIp, UrlRefused } from './ssrf.mjs';

// Playwright device descriptors. Chromium-based (Android) devices, so the user agent matches the browser that renders.
export const DEVICES = Object.freeze({ desktop: 'Desktop Chrome', mobile: 'Pixel 7', tablet: 'Galaxy Tab S9' });
export const DEVICE_NAMES = Object.freeze(Object.keys(DEVICES));

export function browserPolicy(env = {}) {
  if (env.CRAWL_BROWSER !== 'true') return null;
  const int = (v, d, lo, hi) => { const n = v === undefined || v === '' ? d : Number(v); return Number.isInteger(n) && n >= lo && n <= hi ? n : d; };
  return Object.freeze({
    executablePath: (env.CRAWL_BROWSER_EXECUTABLE || '').trim() || null,   // default: Playwright's own Chromium
    maxConcurrency: int(env.CRAWL_BROWSER_MAX_CONCURRENCY, 2, 1, 8),
    navigationTimeoutSecs: int(env.CRAWL_BROWSER_TIMEOUT_SECS, 30, 5, 120),
    settleMs: int(env.CRAWL_BROWSER_SETTLE_MS, 3000, 0, 15000),          // extra wait for network idle after load
  });
}

// Context options for a device: screen size, user agent, scale and touch, from Playwright's descriptor.
export function deviceOptions(device, devices) {
  const name = DEVICES[device];
  const d = name && devices[name];
  if (!d) throw Error('unknown_device');
  return {
    userAgent: d.userAgent, viewport: { ...d.viewport }, ...(d.screen ? { screen: { ...d.screen } } : {}),
    deviceScaleFactor: d.deviceScaleFactor, isMobile: d.isMobile, hasTouch: d.hasTouch,
  };
}

// Chromium flags: no WebRTC to non-proxied UDP, no background or prefetch traffic outside the page's own requests.
export const CHROMIUM_ARGS = Object.freeze([
  '--force-webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--webrtc-ip-handling-policy=disable_non_proxied_udp',
  '--dns-prefetch-disable',
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-domain-reliability',
  '--disable-sync',
  '--no-first-run',
]);

// A hop to one of these refuses the whole page. The other reason, a name that does not exist (`dns_failed`), says nothing about
// the page: a tracking pixel often leads to a host that is gone.
export const NOT_PUBLIC = new Set(['private_address', 'private_host', 'port_not_allowed', 'credentials_in_url', 'scheme_not_allowed', 'invalid_url']);
const isHttp = u => /^https?:/i.test(u);
const hostOf = u => { try { return new URL(u).hostname.replace(/^\[|\]$/g, '').toLowerCase(); } catch { return null; } };

// One guard per page. attach() before navigation; verify() after the load.
export class PageGuard {
  constructor(policy, { resolver } = {}) {
    this.policy = policy; this.resolver = resolver;
    this.seen = []; this.responses = []; this.aborted = new Set();
    this.blocked = []; this.websockets = 0; this.cache = new Map();
  }

  // -> null when allowed, else the refusal reason. Results are cached per URL for the page's lifetime.
  async reasonFor(url) {
    if (!isHttp(url)) return null;   // data:, blob:, about: are local
    if (!this.cache.has(url)) {
      this.cache.set(url, checkUrl(url, this.policy, ...(this.resolver ? [this.resolver] : [])).then(() => null, e => (e instanceof UrlRefused ? e.reason : 'invalid_url')));
    }
    return this.cache.get(url);
  }

  async route(route) {
    const req = route.request(); const url = req.url();
    const reason = await this.reasonFor(url);
    if (!reason) return route.continue();
    this.aborted.add(req);
    this.blocked.push({ url, reason });
    return route.abort('blockedbyclient');
  }

  async attach(page) {
    page.on('request', r => this.seen.push(r));
    page.on('response', r => this.responses.push(r));
    await page.route('**/*', r => this.route(r));
    if (typeof page.routeWebSocket === 'function') await page.routeWebSocket(/.*/, ws => { this.websockets++; ws.close({ code: 1008, reason: 'blocked' }); });
  }

  // -> { ok: true } | { ok: false, url, reason }. Checks every hop the route guard did not stop (redirects included).
  async verify(page, mainResponse) {
    const hops = [];
    for (const r of this.seen) if (!this.aborted.has(r)) hops.push(r.url());
    for (let r = mainResponse?.request?.(); r; r = r.redirectedFrom()) hops.push(r.url());
    if (page?.url) hops.push(page.url());
    for (const url of new Set(hops)) {
      const reason = await this.reasonFor(url);
      if (NOT_PUBLIC.has(reason)) return { ok: false, url, reason: 'non_public_hop' };
    }
    return { ok: true };
  }
}

// Connect-time guard: a proxy-chain server on 127.0.0.1 that Chromium is launched with. Every connection the browser
// opens (HTTP requests, HTTPS and WebSocket tunnels, redirect hops) passes check(); a refused one gets 403 and is never
// opened. DNS is resolved here and the connection goes to the vetted address. With CRAWL_PROXY_URL the traffic is
// chained to that proxy after the same host check (the upstream proxy then resolves the name itself).
export class GuardProxy {
  constructor(policy, { resolver = lookup } = {}) { this.policy = policy; this.resolver = resolver; this.blocked = []; this.server = null; }

  // -> null when allowed, else the reason. The same rules as checkUrl(), for a host and port.
  async check(hostname, port) {
    const host = String(hostname || '').replace(/^\[|\]$/g, '');
    const url = `http://${net.isIPv6(host) ? `[${host}]` : host}:${Number(port) || 80}/`;
    try { await checkUrl(url, this.policy, (h, o) => new Promise((res, rej) => this.resolver(h, o, (e, a) => (e ? rej(e) : res(a))))); return null; } catch (e) { return e instanceof UrlRefused ? e.reason : 'invalid_url'; }
  }

  // dns.lookup replacement for outgoing connections: refuses private answers, so the address connected to is a vetted one.
  vettedLookup(hostname, options, callback) {
    if (typeof options === 'function') { callback = options; options = {}; }
    const allow = this.policy.allowPrivateHosts || new Set();
    this.resolver(hostname, { ...options, all: true, verbatim: true }, (err, addrs) => {
      if (err) return callback(err);
      const list = Array.isArray(addrs) ? addrs : [{ address: addrs, family: net.isIP(addrs) }];
      if (!list.length || (!allow.has(String(hostname).toLowerCase()) && list.some(a => isPrivateIp(a.address)))) {
        return callback(Object.assign(new Error('private_address'), { code: 'EPRIVATE' }));
      }
      if (options.all) return callback(null, list);
      return callback(null, list[0].address, list[0].family);
    });
  }

  async start() {
    const { Server, RequestError } = await import('proxy-chain');
    this.server = new Server({
      port: 0, host: '127.0.0.1', verbose: false,
      prepareRequestFunction: async ({ hostname, port }) => {
        const reason = await this.check(hostname, port);
        if (reason) { this.blocked.push({ host: hostname, port, reason, at: Date.now() }); throw new RequestError('blocked by crawlee-server address guard', 403); }
        if (this.policy.proxyUrl) return { upstreamProxyUrl: this.policy.proxyUrl };
        return { dnsLookup: (h, o, cb) => this.vettedLookup(h, o, cb) };
      },
    });
    this.server.on('requestFailed', () => {});   // refused and failed targets are reported by the crawl, not logged here
    await this.server.listen();
    return `http://127.0.0.1:${this.server.port}`;
  }

  async close() { if (this.server) await this.server.close(true).catch(() => {}); this.server = null; }
}

// Loads Playwright lazily and returns what a browser crawl needs. Throws 'browser_unavailable' if it cannot load.
export async function loadBrowserKit(policy, device, proxyServer) {
  let crawlee, playwright;
  try { [crawlee, playwright] = await Promise.all([import('@crawlee/playwright'), import('playwright')]); } catch { throw Error('browser_unavailable'); }
  if (!proxyServer) throw Error('guard_proxy_required');
  const context = { ...deviceOptions(device, playwright.devices), serviceWorkers: 'block', acceptDownloads: false, javaScriptEnabled: true };
  return {
    PlaywrightCrawler: crawlee.PlaywrightCrawler,
    userAgent: context.userAgent,
    crawlerOptions: {
      browserPool: crawlee.playwrightBrowserPool({
        launchContext: {
          launcher: playwright.chromium,
          useIncognitoPages: true,           // one fresh context per page, created with the device options below
          // All traffic through the guard proxy; "<-loopback>" removes Chromium's built-in bypass for localhost/127.0.0.1.
          launchOptions: { headless: true, args: [...CHROMIUM_ARGS], proxy: { server: proxyServer, bypass: '<-loopback>' }, ...(policy.executablePath ? { executablePath: policy.executablePath } : {}) },
        },
        useFingerprints: false,            // the device descriptor decides the user agent and screen, nothing random
        prePageCreateHooks: [(_id, _controller, pageOptions) => { if (pageOptions) Object.assign(pageOptions, context); }],
      }),
      navigationTimeoutSecs: policy.navigationTimeoutSecs,
    },
  };
}
