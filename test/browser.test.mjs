// Browser mode (render=browser, 2.3.0). Unit tests always run; the crawl tests need Chromium and are skipped without it
// (the light image has none). Set CRAWL_BROWSER_EXECUTABLE to use an installed Chrome, or run `npx playwright install chromium`.
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { chromium, devices } from 'playwright';
import { startFixture } from './fixture-site.mjs';
import { runCrawl, crawlPolicy, validateRequest, BadRequest } from '../src/crawl.mjs';
import { createServer } from '../src/server.mjs';
import { browserPolicy, deviceOptions, DEVICES, DEVICE_NAMES, PageGuard, GuardProxy, CHROMIUM_ARGS } from '../src/browser.mjs';

// A browser is present when one actually launches (Playwright's Chromium or headless shell, or CRAWL_BROWSER_EXECUTABLE).
// CRAWL_BROWSER_REQUIRED=1 (the browser image build) turns a missing browser into a failure instead of a skip.
const exe = process.env.CRAWL_BROWSER_EXECUTABLE;
if (exe && !existsSync(exe)) throw Error('CRAWL_BROWSER_EXECUTABLE does not exist: ' + exe);
const haveBrowser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) }).then(b => b.close().then(() => true), () => false);
if (!haveBrowser && process.env.CRAWL_BROWSER_REQUIRED === '1') throw Error('CRAWL_BROWSER_REQUIRED=1 but Chromium did not launch');
const skip = haveBrowser ? false : 'no Chromium (set CRAWL_BROWSER_EXECUTABLE or run `npx playwright install --only-shell chromium`)';
const env = extra => ({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_MAX_SECONDS: '90', CRAWL_BROWSER: 'true', CRAWL_BROWSER_SETTLE_MS: '500', ...(process.env.CRAWL_BROWSER_EXECUTABLE ? { CRAWL_BROWSER_EXECUTABLE: process.env.CRAWL_BROWSER_EXECUTABLE } : {}), ...extra });
const fixture = async t => { const f = await startFixture({ duplicate: false }); t.after(() => f.server.close()); return f; };
const BadReq = msg => e => e instanceof BadRequest && e.message === msg;

test('browser: off unless CRAWL_BROWSER=true; settings are bounded', () => {
  assert.equal(browserPolicy({}), null);
  assert.equal(browserPolicy({ CRAWL_BROWSER: '1' }), null);
  const p = browserPolicy({ CRAWL_BROWSER: 'true', CRAWL_BROWSER_MAX_CONCURRENCY: '99', CRAWL_BROWSER_TIMEOUT_SECS: '2', CRAWL_BROWSER_SETTLE_MS: 'x' });
  assert.deepEqual({ ...p }, { executablePath: null, maxConcurrency: 2, navigationTimeoutSecs: 30, settleMs: 3000 });
  assert.equal(browserPolicy({ CRAWL_BROWSER: 'true', CRAWL_BROWSER_EXECUTABLE: ' /usr/bin/chrome ' }).executablePath, '/usr/bin/chrome');
});

test('browser: request validation for render=browser and device', () => {
  const off = crawlPolicy({});
  const on = crawlPolicy({ CRAWL_BROWSER: 'true' });
  assert.throws(() => validateRequest({ url: 'http://a.test/', render: 'browser' }, off), BadReq('browser_not_configured'));
  assert.throws(() => validateRequest({ url: 'http://a.test/', device: 'mobile' }, on), BadReq('device_requires_render_browser'));
  assert.throws(() => validateRequest({ url: 'http://a.test/', render: 'browser', device: 'watch' }, on), BadReq('device_must_be_desktop_mobile_or_tablet'));
  assert.throws(() => validateRequest({ url: 'http://a.test/', render: 'browserish' }, on), BadReq('render_must_be_auto_never_always_or_browser'));
  const r = validateRequest({ url: 'http://a.test/', render: 'browser' }, on);
  assert.equal(r.render, 'browser'); assert.equal(r.device, 'desktop');   // stays 'browser' without Firecrawl
  assert.equal(validateRequest({ url: 'http://a.test/', render: 'browser', device: 'tablet' }, on).device, 'tablet');
  assert.equal(validateRequest({ url: 'http://a.test/' }, on).device, null);
});

test('browser: device views take screen size, user agent and touch from Playwright descriptors', () => {
  assert.deepEqual(DEVICE_NAMES, ['desktop', 'mobile', 'tablet']);
  for (const name of Object.values(DEVICES)) assert.ok(devices[name], 'descriptor exists: ' + name);
  const d = deviceOptions('desktop', devices), m = deviceOptions('mobile', devices), t = deviceOptions('tablet', devices);
  assert.equal(d.isMobile, false); assert.equal(d.hasTouch, false); assert.ok(d.viewport.width >= 1024);
  assert.equal(m.isMobile, true); assert.equal(m.hasTouch, true); assert.ok(m.viewport.width < 600); assert.match(m.userAgent, /Mobile/);
  assert.equal(t.hasTouch, true); assert.ok(t.viewport.width >= 600 && t.viewport.width < 1024); assert.doesNotMatch(t.userAgent, /Mobile/);
  for (const o of [d, m, t]) assert.match(o.userAgent, /Chrome\//);
  assert.throws(() => deviceOptions('watch', devices), /unknown_device/);
  assert.ok(CHROMIUM_ARGS.some(a => a.includes('webrtc-ip-handling-policy=disable_non_proxied_udp')));
});

// Fakes shaped like Playwright's Request / Response / Route, for the guard's decision logic.
const fakeReq = (url, from = null) => ({ url: () => url, redirectedFrom: () => from });
const fakeRes = (url, ip, req = fakeReq(url)) => ({ url: () => url, request: () => req, serverAddr: async () => (ip ? { ipAddress: ip, port: 443 } : null) });
const publicDns = async () => [{ address: '93.184.216.34' }];

test('browser guard: routes refuse private targets before they leave and count them', async () => {
  const g = new PageGuard({ allowPrivateHosts: new Set() }, { resolver: publicDns });
  const calls = [];
  const route = url => { const req = fakeReq(url); return { request: () => req, continue: async () => calls.push(['continue', url]), abort: async why => calls.push(['abort', url, why]) }; };
  await g.route(route('https://shop.test/a'));
  await g.route(route('http://169.254.169.254/latest/meta-data'));
  await g.route(route('http://localhost/admin'));
  await g.route(route('https://shop.test:8443/x'));
  assert.deepEqual(calls.map(c => c[0]), ['continue', 'abort', 'abort', 'abort']);
  assert.equal(calls[1][2], 'blockedbyclient');
  assert.deepEqual(g.blocked.map(b => b.reason), ['private_address', 'private_host', 'port_not_allowed']);
  assert.equal(await g.reasonFor('data:text/html,hi'), null);
});

test('browser guard: an unrouted redirect hop refuses the page; the reported peer (the guard proxy) is not used', async () => {
  const policy = { allowPrivateHosts: new Set() };
  // Redirect hop (route() never sees it): public start -> 10.0.0.8 -> public final.
  const hop = new PageGuard(policy, { resolver: publicDns });
  const first = fakeReq('https://shop.test/start'); const mid = fakeReq('http://10.0.0.8/internal', first); const last = fakeReq('https://shop.test/end', mid);
  hop.seen.push(first, mid, last);
  assert.deepEqual(await hop.verify({ url: () => 'https://shop.test/end' }, fakeRes('https://shop.test/end', '93.184.216.34', last)), { ok: false, url: 'http://10.0.0.8/internal', reason: 'non_public_hop' });
  // Regression (2.3.0 browser-capture failure): Chromium reports the local proxy it connected through as every response's
  // peer. A public page whose responses all show 127.0.0.1 must pass.
  const viaProxy = new PageGuard(policy, { resolver: publicDns });
  viaProxy.seen.push(fakeReq('https://shop.test/'), fakeReq('https://shop.test/app.js'));
  viaProxy.responses.push(fakeRes('https://shop.test/', '127.0.0.1'), fakeRes('https://shop.test/app.js', '127.0.0.1'));
  assert.deepEqual(await viaProxy.verify({ url: () => 'https://shop.test/' }, null), { ok: true });
  // A request the guard aborted is not a hop (nothing was fetched).
  const ok = new PageGuard(policy, { resolver: publicDns });
  const aborted = fakeReq('http://127.0.0.1/pixel'); ok.seen.push(fakeReq('https://shop.test/'), aborted); ok.aborted.add(aborted);
  assert.deepEqual(await ok.verify({ url: () => 'https://shop.test/' }, null), { ok: true });
});

test('guard proxy: refuses private hosts and ports, and DNS answers that turn private (rebinding)', async () => {
  const dns = map => (host, opts, cb) => { const a = map[host]; if (!a) return cb(Object.assign(new Error('nx'), { code: 'ENOTFOUND' })); cb(null, a.map(address => ({ address, family: address.includes(':') ? 6 : 4 }))); };
  const g = new GuardProxy({ allowPrivateHosts: new Set(['fixture.test']) }, { resolver: dns({ 'shop.test': ['93.184.216.34'], 'rebind.test': ['93.184.216.34', '10.0.0.5'], 'fixture.test': ['127.0.0.1'] }) });
  assert.equal(await g.check('shop.test', 443), null);
  assert.equal(await g.check('shop.test', 80), null);
  assert.equal(await g.check('shop.test', 8443), 'port_not_allowed');
  assert.equal(await g.check('169.254.169.254', 80), 'private_address');
  assert.equal(await g.check('::1', 443), 'private_address');
  assert.equal(await g.check('localhost', 80), 'private_host');
  assert.equal(await g.check('rebind.test', 443), 'private_address');
  assert.equal(await g.check('nowhere.test', 443), 'dns_failed');
  assert.equal(await g.check('fixture.test', 9999), null);
  const lookup = host => new Promise(res => g.vettedLookup(host, {}, (err, address) => res(err ? err.code : address)));
  assert.equal(await lookup('shop.test'), '93.184.216.34');
  assert.equal(await lookup('rebind.test'), 'EPRIVATE');       // the connection never gets a private address
  assert.equal(await lookup('fixture.test'), '127.0.0.1');     // allow-listed test host
  const all = await new Promise(res => g.vettedLookup('shop.test', { all: true }, (e, a) => res(a)));
  assert.deepEqual(all.map(a => a.address), ['93.184.216.34']);
});

test('guard proxy: a real proxy refuses a private target with 403 and forwards an allowed one', async t => {
  const f = await fixture(t);
  const g = new GuardProxy({ allowPrivateHosts: new Set(['127.0.0.1']) });
  const proxy = await g.start(); t.after(() => g.close());
  const via = (target) => new Promise((resolve, reject) => {
    const u = new URL(proxy);
    const req = http.request({ host: u.hostname, port: u.port, method: 'GET', path: target, headers: { host: new URL(target).host } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end();
  });
  const port = new URL(f.base).port;
  assert.equal(await via(f.base + '/inventory/1'), 200);
  assert.equal(await via(`http://localhost:${port}/inventory/1`), 403);
  assert.deepEqual(g.blocked.map(b => b.reason), ['port_not_allowed']);
});

// Regression guard for dependency bumps (proxy-chain 2.x -> 3.x): the proxy must resolve every outgoing connection through
// vettedLookup, for plain HTTP and for CONNECT tunnels, so an answer that turns private after the host check
// (DNS rebinding) is never connected to. If a proxy-chain release ignored `dnsLookup`, these fail.
test('guard proxy: outgoing HTTP and CONNECT connections use the vetted DNS lookup; a rebinding answer is never connected', async t => {
  const target = http.createServer((q, r) => r.end('ok'));
  await new Promise(r => target.listen(0, '127.0.0.1', r)); t.after(() => target.close());
  const port = target.address().port;
  let rebindCalls = 0;
  const resolver = (host, opts, cb) => {
    let address = '127.0.0.1';
    if (host === 'rebind.test') address = rebindCalls++ === 0 ? '93.184.216.34' : '127.0.0.1';  // public for the check, private at connect
    const list = [{ address, family: 4 }];
    return opts && opts.all ? cb(null, list) : cb(null, address, 4);
  };
  const g = new GuardProxy({ allowPrivateHosts: new Set(['fixture.test']) }, { resolver });
  const lookups = []; const vetted = g.vettedLookup.bind(g);
  g.vettedLookup = (host, ...rest) => { lookups.push(host); return vetted(host, ...rest); };
  const proxy = new URL(await g.start()); t.after(() => g.close());
  const get = (target, host) => new Promise((resolve, reject) => {
    const req = http.request({ host: proxy.hostname, port: proxy.port, path: target, headers: { host } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject); req.end();
  });
  const connect = authority => new Promise(resolve => {
    const req = http.request({ host: proxy.hostname, port: proxy.port, method: 'CONNECT', path: authority });
    req.on('connect', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
    req.on('response', res => { res.resume(); resolve(res.statusCode); });
    req.on('error', () => resolve('error')); req.end();
  });
  assert.equal(await get(`http://fixture.test:${port}/`, `fixture.test:${port}`), 200);
  assert.equal(await connect(`fixture.test:${port}`), 200);
  assert.deepEqual(lookups, ['fixture.test', 'fixture.test'], 'both connections resolved through vettedLookup');
  const rebound = await get('http://rebind.test/', 'rebind.test');
  assert.notEqual(rebound, 200, 'a host that resolves private at connect time is not fetched');
  assert.ok(rebindCalls >= 2, 'the connect-time lookup ran after the host check');
  assert.ok(lookups.includes('rebind.test'));
});

test('browser: API answers 400 when browser mode is off and /healthz lists the devices when on', async t => {
  const start = async e => { const s = createServer({ env: { CRAWL_TOKEN: 'x'.repeat(32), ...e } }); await new Promise(r => s.listen(0, '127.0.0.1', r)); t.after(() => s.close()); return 'http://127.0.0.1:' + s.address().port; };
  const off = await start({});
  const r = await fetch(off + '/v1/crawl', { method: 'POST', headers: { authorization: 'Bearer ' + 'x'.repeat(32), 'content-type': 'application/json' }, body: JSON.stringify({ url: 'https://example.com/', render: 'browser' }) });
  assert.equal(r.status, 400); assert.deepEqual(await r.json(), { error: 'browser_not_configured' });
  assert.equal((await (await fetch(off + '/healthz')).json()).browser, false);
  const on = await start({ CRAWL_BROWSER: 'true' });
  assert.deepEqual((await (await fetch(on + '/healthz')).json()).browser, { devices: ['desktop', 'mobile', 'tablet'] });
});

test('browser crawl: each device gets its own screen size, touch setting and user agent', { skip }, async t => {
  const f = await fixture(t);
  const sel = { width: '.width', touch: '.touch', mobile: '.mobile', layout: '.layout' };
  const got = {};
  for (const device of DEVICE_NAMES) {
    const out = await runCrawl({ start_urls: [f.base + '/js/device'], mode: 'page', render: 'browser', device, selectors: sel }, crawlPolicy(env()));
    assert.equal(out.status, 'ok', JSON.stringify(out.failures));
    const rec = out.records[0];
    assert.equal(rec.fetched_via, 'browser'); assert.equal(rec.device, device);
    assert.equal(out.browser.device, device); assert.equal(out.browser.pages_rendered, 1);
    assert.equal(out.browser.user_agent, devices[DEVICES[device]].userAgent);
    assert.equal(out.firecrawl.render, 'browser');
    got[device] = Object.fromEntries(Object.keys(sel).map(k => [k, rec.fields?.[k]?.value ?? rec.fields?.[k] ?? rec[k]]));
  }
  t.diagnostic(JSON.stringify(got));
  const val = (d, k) => String(typeof got[d][k] === 'object' ? JSON.stringify(got[d][k]) : got[d][k]);
  assert.equal(val('desktop', 'width'), String(devices[DEVICES.desktop].viewport.width)); assert.equal(val('mobile', 'width'), String(devices[DEVICES.mobile].viewport.width));
  assert.match(val('desktop', 'layout'), /desktop/); assert.match(val('desktop', 'touch'), /false/);
  assert.match(val('mobile', 'layout'), /phone/); assert.match(val('mobile', 'touch'), /true/); assert.match(val('mobile', 'mobile'), /true/);
  assert.match(val('tablet', 'layout'), /tablet/); assert.match(val('tablet', 'touch'), /true/); assert.match(val('tablet', 'mobile'), /false/);
});

test('browser crawl: JavaScript-only listings are rendered, followed and extracted without Firecrawl', { skip }, async t => {
  const f = await fixture(t);
  const out = await runCrawl({ start_urls: [f.base + '/js/list'], mode: 'crawl', profile: 'vehicle', render: 'browser', device: 'mobile', include_patterns: [f.base + '/js/item/*'], max_pages: 6, max_depth: 1 }, crawlPolicy(env()));
  assert.equal(out.stats.records, 3, JSON.stringify({ stats: out.stats, failures: out.failures, refused: out.refused }));
  for (const rec of out.records) {
    const truth = f.inv.find(v => rec.listing_url.endsWith('/js/item/' + v.id));
    assert.equal(rec.make, truth.make); assert.equal(rec.model, truth.model);
    assert.equal(rec.fetched_via, 'browser'); assert.equal(rec.device, 'mobile');
  }
  assert.equal(out.firecrawl.pages_rendered, 0);
});

test('browser crawl: a redirect to a private host refuses the page; private subresources and sockets are blocked', { skip }, async t => {
  const f = await fixture(t);
  const redir = await runCrawl({ start_urls: [f.base + '/js/redirect-private'], mode: 'page', render: 'browser' }, crawlPolicy(env()));
  assert.equal(redir.records.length, 0);
  assert.deepEqual(redir.refused, [{ url: f.base + '/js/redirect-private', reason: 'non_public_hop' }]);
  assert.equal(redir.browser.pages_refused, 1); assert.equal(redir.status, 'failed');
  assert.ok(redir.browser.blocked_connections >= 1, 'the guard proxy refused the redirect hop before connecting');

  const img = await runCrawl({ start_urls: [f.base + '/js/img-private'], mode: 'page', render: 'browser' }, crawlPolicy(env()));
  assert.equal(img.records.length, 1, JSON.stringify(img));
  assert.ok(img.browser.blocked_requests >= 1, 'private image blocked');
  assert.equal(img.browser.pages_refused, 0);

  const ws = await runCrawl({ start_urls: [f.base + '/js/ws'], mode: 'page', render: 'browser' }, crawlPolicy(env()));
  assert.equal(ws.records.length, 1);
  assert.equal(ws.browser.blocked_websockets, 1);

  const json = await runCrawl({ start_urls: [f.base + '/js/json'], mode: 'page', render: 'browser' }, crawlPolicy(env()));
  assert.deepEqual(json.failures, [{ url: f.base + '/js/json', error: 'non_html' }]);
});

test('browser crawl: capture stores the rendered HTML with SHA-256, device, user agent and fetch method', { skip }, async t => {
  const f = await fixture(t);
  const dir = await mkdtemp(join(tmpdir(), 'browser-capture-')); t.after(() => rm(dir, { recursive: true, force: true }));
  const out = await runCrawl({ start_urls: [f.base + '/js/item/2'], mode: 'page', profile: 'vehicle', render: 'browser', device: 'tablet', capture: true }, crawlPolicy(env({ CRAWL_CAPTURE_DIR: dir })), { clientId: 'tok_test' });
  assert.equal(out.status, 'ok', JSON.stringify(out));
  const rec = out.records[0];
  const body = await readFile(join(dir, rec.capture_id + '.body'));
  assert.equal(rec.sha256, createHash('sha256').update(body).digest('hex'));
  assert.match(body.toString('utf8'), /itemprop="vehicleIdentificationNumber"/, 'stored body is the rendered DOM, not the script shell');
  const meta = JSON.parse(await readFile(join(dir, rec.capture_id + '.json'), 'utf8'));
  assert.equal(meta.fetch_method, 'browser'); assert.equal(meta.rendered, true); assert.equal(meta.recovered, false);
  assert.equal(meta.device, 'tablet'); assert.equal(meta.user_agent, devices[DEVICES.tablet].userAgent);
  assert.equal(meta.content_type, 'text/html; charset=utf-8'); assert.equal(meta.url, f.base + '/js/item/2');
});

test('browser crawl: a job cut off after any page continues from its journal with the same records', { skip }, async t => {
  const f = await fixture(t); const policy = crawlPolicy(env());
  const body = { start_urls: [f.base + '/js/list'], mode: 'crawl', profile: 'vehicle', include_patterns: [f.base + '/js/item/*'], render: 'browser', max_pages: 10, max_depth: 1 };
  const journal = lines => { const j = { crawlId: 'job-1', lines, saved: [...lines], append: async l => { j.saved.push(l); }, replace: async ls => { j.saved = [...ls]; } }; return j; };
  const whole = journal([]); const want = await runCrawl(body, policy, { journal: whole });
  assert.equal(want.records.length, 3, JSON.stringify(want)); assert.equal(whole.saved.length, 5);   // the start list, the list page, 3 items
  const again = await runCrawl(body, policy, { journal: journal(JSON.parse(JSON.stringify(whole.saved.slice(0, 3)))) });
  const vins = r => r.records.map(x => x.vin).sort();
  assert.deepEqual(vins(again), vins(want)); assert.equal(again.browser.pages_rendered, want.browser.pages_rendered); assert.equal(again.stats.pages_fetched, want.stats.pages_fetched);
});

test('PROOF ONLY, removed before review: fails where the browser tests are required', { skip: process.env.CRAWL_BROWSER_REQUIRED !== '1' }, () => assert.fail('proof'));
