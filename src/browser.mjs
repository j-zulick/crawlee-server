// Browser mode (render=browser): Crawlee's PlaywrightCrawler with Chromium, emulating one device per crawl.
//
// Off unless CRAWL_BROWSER=true. The light image has no Chromium; the browser image (tag suffix -browser) does.
// Playwright and @crawlee/playwright are imported only when a browser crawl runs, so the light image never loads them.
//
// Address guard, the same model as SerpVet's Camoufox reader:
//   1. Every request the page makes goes through page.route(): checkUrl() before it leaves; refused ones are aborted
//      (counted, the page is kept, because nothing was fetched).
//   2. Playwright's route() does not see redirect hops, and DNS can change between the check and the connection. So
//      after the load, every URL the browser requested (including each redirect hop) is checked again, and so is the
//      IP address the browser actually connected to for every response. Any non-public hop that was not stopped by
//      step 1 refuses the whole page: no record, no capture, no content returned.
//   The container's egress firewall is still the layer that stops the hop itself; this layer guarantees nothing
//   private is returned.
// WebSockets are closed, service workers are blocked (so route() sees every request) and WebRTC is limited to proxied
// UDP, so none of them can reach around the guard.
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

  // -> { ok: true } | { ok: false, url, reason }. Checks every hop the guard did not stop, then the connected peers.
  async verify(page, mainResponse) {
    const hops = [];
    for (const r of this.seen) if (!this.aborted.has(r)) hops.push(r.url());
    for (let r = mainResponse?.request?.(); r; r = r.redirectedFrom()) hops.push(r.url());
    if (page?.url) hops.push(page.url());
    for (const url of new Set(hops)) {
      const reason = await this.reasonFor(url);
      if (reason) return { ok: false, url, reason: 'non_public_hop' };
    }
    const allow = this.policy.allowPrivateHosts || new Set();
    for (const r of this.responses) {
      if (allow.has(hostOf(r.url()))) continue;
      let addr = null; try { addr = await r.serverAddr(); } catch { /* served from cache or aborted: nothing connected */ }
      if (addr?.ipAddress && isPrivateIp(String(addr.ipAddress).replace(/^\[|\]$/g, ''))) return { ok: false, url: r.url(), reason: 'non_public_peer' };
    }
    return { ok: true };
  }
}

// Crawlee's Playwright plugin always launches Chromium with its own local proxy (127.0.0.1, from proxy-chain) so that
// per-context proxies can work. Through that proxy every response's serverAddr() is 127.0.0.1, and the peer check in
// PageGuard.verify() refuses every real page as non_public_peer. Bypassing the proxy for all hosts makes Chromium
// connect to the site itself, so serverAddr() is the address it really reached. With CRAWL_PROXY_URL set, Crawlee
// routes through the operator's proxy instead and this is left alone.
export const DIRECT_CONNECTION = Object.freeze({ bypass: '*' });

// Loads Playwright lazily and returns what a browser crawl needs. Throws 'browser_unavailable' if it cannot load.
// proxied: true when CRAWL_PROXY_URL is set (Crawlee then connects through that proxy).
export async function loadBrowserKit(policy, device, { proxied = false } = {}) {
  let crawlee, playwright;
  try { [crawlee, playwright] = await Promise.all([import('@crawlee/playwright'), import('playwright')]); } catch { throw Error('browser_unavailable'); }
  const context = { ...deviceOptions(device, playwright.devices), serviceWorkers: 'block', acceptDownloads: false, javaScriptEnabled: true };
  return {
    PlaywrightCrawler: crawlee.PlaywrightCrawler,
    userAgent: context.userAgent,
    crawlerOptions: {
      launchContext: {
        launcher: playwright.chromium,
        useIncognitoPages: true,           // one fresh context per page, created with the device options below
        launchOptions: { headless: true, args: [...CHROMIUM_ARGS], ...(proxied ? {} : { proxy: { ...DIRECT_CONNECTION } }), ...(policy.executablePath ? { executablePath: policy.executablePath } : {}) },
      },
      browserPoolOptions: {
        useFingerprints: false,            // the device descriptor decides the user agent and screen, nothing random
        prePageCreateHooks: [(_id, _controller, pageOptions) => { if (pageOptions) Object.assign(pageOptions, context); }],
      },
      headless: true,
      navigationTimeoutSecs: policy.navigationTimeoutSecs,
    },
  };
}
