// Firecrawl integration, fully offline: a fixture site whose listings are JavaScript-only or blocked for plain HTTP,
// and a fake Firecrawl API that "renders" them. No real Firecrawl or internet needed.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { load } from 'cheerio';
import { inventory, page } from './fixture-site.mjs';
import { runCrawl, crawlPolicy, validateRequest, BadRequest } from '../src/crawl.mjs';
import { looksClientRendered, firecrawlPolicy } from '../src/firecrawl.mjs';

const KEY = 'fc-test-key-0123456789abcdef'; // gitleaks:allow (fake key for the fake Firecrawl server)
const listen = srv => new Promise(r => srv.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${srv.address().port}`)));

// Site: /spa (index with real links) -> /spa/item/N (empty app shell); /blocked (index) -> /blocked/item/N (403).
async function startSite(n = 6) {
  const inv = inventory(n);
  const shell = '<!doctype html><html><head><title>Loading…</title><script src="/app.js"></script></head><body><div id="root"></div><noscript>Please enable JavaScript.</noscript></body></html>';
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const send = (code, body) => { res.writeHead(code, { 'content-type': 'text/html' }); res.end(body); };
    if (u.pathname === '/robots.txt') return send(200, 'User-agent: *\nAllow: /\n');
    for (const kind of ['spa', 'blocked', 'static']) {
      if (u.pathname === '/' + kind) return send(200, `<!doctype html><html><head><title>${kind} inventory</title></head><body><h1>Inventory</h1><ul>${inv.map(v => `<li><a href="/${kind}/item/${v.id}">${v.year} ${v.make} ${v.model}</a></li>`).join('')}</ul></body></html>`);
      const m = u.pathname.match(new RegExp(`^/${kind}/item/(\\d+)$`));
      if (m) {
        const v = inv[+m[1] - 1]; if (!v) return send(404, 'no');
        if (kind === 'spa') return send(200, shell);
        if (kind === 'blocked') return send(403, '<h1>Access denied</h1>');
        return send(200, page(v));
      }
    }
    send(404, 'not found');
  });
  const base = await listen(server);
  return { server, inv, base };
}

// Fake Firecrawl: /v2/scrape returns the fully rendered listing for any item URL; /v2/map lists the site as
// { url } objects, as Firecrawl v2 does. /v1/* answers ENDPOINT_REMOVED, as the real server has since 2026-12-10.
async function startFirecrawl(site, { fail = false, finalUrl = null, extraMapLinks = [] } = {}) {
  const calls = { scrape: [], map: [], unauthorized: 0, v1: 0 };
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const c of req) body += c;
    const json = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== 'Bearer ' + KEY) { calls.unauthorized++; return json(401, { success: false }); }
    const { url } = JSON.parse(body || '{}');
    if (fail) return json(500, { success: false, error: 'boom' });
    if (req.url.startsWith('/v1/')) { calls.v1++; return json(404, { success: false, code: 'ENDPOINT_REMOVED', error: req.url + ' is deprecated. Use /v2 instead.' }); }
    if (req.url === '/v2/scrape') {
      calls.scrape.push(url); calls.maxAge = JSON.parse(body).maxAge;
      const m = new URL(url).pathname.match(/\/item\/(\d+)$/);
      const v = m && site.inv[+m[1] - 1];
      if (!v) return json(200, { success: true, data: { rawHtml: '<html><body><p>nothing</p></body></html>', metadata: { url, statusCode: 404 } } });
      return json(200, { success: true, data: { rawHtml: page(v), metadata: { url: finalUrl || url, sourceURL: url, statusCode: 200 } } });
    }
    if (req.url === '/v2/map') {
      calls.map.push(url);
      return json(200, { success: true, links: [...site.inv.map(v => ({ url: `${site.base}/spa/item/${v.id}` })), { url: `${site.base}/spa/item/1#reviews` }, { url: 'https://elsewhere.example/item/9' }, ...extraMapLinks] });
    }
    json(404, { success: false });
  });
  const base = await listen(server);
  return { server, calls, base };
}

const policyWith = (fcBase, extra = {}) => crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_MAX_SECONDS: '60', ...(fcBase ? { FIRECRAWL_URL: fcBase, FIRECRAWL_API_KEY: KEY } : {}), ...extra });
const FIELDS = ['vin', 'year', 'make', 'model', 'trim', 'price', 'mileage', 'exterior_color', 'status'];
function accuracy(records, inv, prefix) {
  let ok = 0, total = 0;
  for (const truth of inv) {
    const rec = records.find(r => r.listing_url.endsWith(`${prefix}/item/${truth.id}`));
    for (const f of FIELDS) { total++; if (rec && rec[f] === truth[f]) ok++; }
  }
  return ok / total;
}

test('detects JavaScript-built pages', () => {
  assert.equal(looksClientRendered(load('<html><head><script src="a.js"></script></head><body><div id="root"></div></body></html>')), true);
  assert.equal(looksClientRendered(load('<html><body><noscript>You need to enable JavaScript to run this app.</noscript><div>Hi</div></body></html>')), true);
  assert.equal(looksClientRendered(load(page(inventory(3)[2]))), false);
  for (const v of inventory(3)) assert.equal(looksClientRendered(load(page(v))), false, v.style + ' listing is server-rendered');
});

test('config: off without FIRECRAWL_URL; render=always and mode=map need it', () => {
  assert.equal(firecrawlPolicy({}), null);
  const p = policyWith(null);
  assert.equal(validateRequest({ url: 'http://a.test/' }, p).render, 'never');
  assert.throws(() => validateRequest({ url: 'http://a.test/', render: 'always' }, p), e => e instanceof BadRequest && e.message === 'firecrawl_not_configured');
  assert.throws(() => validateRequest({ url: 'http://a.test/', mode: 'map' }, p), e => e instanceof BadRequest && e.message === 'firecrawl_not_configured');
  assert.throws(() => validateRequest({ url: 'http://a.test/', render: 'sometimes' }, policyWith('http://127.0.0.1:9')), BadRequest);
  assert.throws(() => firecrawlPolicy({ FIRECRAWL_URL: 'ftp://x' }));
});

test('render=auto: JavaScript-only listings are fetched through Firecrawl and extracted', async t => {
  const site = await startSite(); const fc = await startFirecrawl(site);
  t.after(() => { site.server.close(); fc.server.close(); });
  const out = await runCrawl({ start_urls: [site.base + '/spa'], profile: 'vehicle', include_patterns: [site.base + '/spa/item/*'], max_pages: 20 }, policyWith(fc.base));
  assert.equal(out.stats.records, site.inv.length, JSON.stringify(out.firecrawl));
  assert.ok(out.records.every(r => r.fetched_via === 'firecrawl'));
  assert.equal(out.firecrawl.pages_rendered, site.inv.length);
  assert.equal(fc.calls.unauthorized, 0);
  assert.ok(accuracy(out.records, site.inv, '/spa') >= 0.98);
  assert.ok(!JSON.stringify(out).includes(KEY), 'API key must never appear in results');
});

test('render=never keeps Firecrawl out; JavaScript-only pages then yield nothing', async t => {
  const site = await startSite(3); const fc = await startFirecrawl(site);
  t.after(() => { site.server.close(); fc.server.close(); });
  const out = await runCrawl({ start_urls: [site.base + '/spa'], profile: 'vehicle', render: 'never', include_patterns: [site.base + '/spa/item/*'] }, policyWith(fc.base));
  assert.equal(out.stats.records, 0); assert.equal(fc.calls.scrape.length, 0);
});

test('static pages never cost a Firecrawl call', async t => {
  const site = await startSite(4); const fc = await startFirecrawl(site);
  t.after(() => { site.server.close(); fc.server.close(); });
  const out = await runCrawl({ start_urls: [site.base + '/static'], profile: 'vehicle', include_patterns: [site.base + '/static/item/*'] }, policyWith(fc.base));
  assert.equal(out.stats.records, 4); assert.ok(out.records.every(r => r.fetched_via === 'http'));
  assert.equal(fc.calls.scrape.length, 0);
});

test('pages blocked for plain HTTP are recovered through Firecrawl', async t => {
  const site = await startSite(4); const fc = await startFirecrawl(site);
  t.after(() => { site.server.close(); fc.server.close(); });
  const out = await runCrawl({ start_urls: [site.base + '/blocked'], profile: 'vehicle', include_patterns: [site.base + '/blocked/item/*'] }, policyWith(fc.base));
  assert.equal(out.stats.records, 4, JSON.stringify({ f: out.failures, fc: out.firecrawl }));
  assert.equal(out.firecrawl.http_failures_recovered, 4);
  assert.equal(out.failures.length, 0);
});

test('Firecrawl outage: structured failures, no crash, no key leak', async t => {
  const site = await startSite(3); const fc = await startFirecrawl(site, { fail: true });
  t.after(() => { site.server.close(); fc.server.close(); });
  const out = await runCrawl({ start_urls: [site.base + '/blocked'], profile: 'vehicle', include_patterns: [site.base + '/blocked/item/*'] }, policyWith(fc.base));
  assert.equal(out.stats.records, 0);
  assert.equal(out.failures.length, 3);
  assert.ok(out.firecrawl.failures.length >= 3 && out.firecrawl.failures.every(f => f.outcome === 'http_500'));
  assert.ok(!JSON.stringify(out).includes(KEY));
});

test('Firecrawl timeout: crawl degrades, records the failure and a limitation', async t => {
  const site = await startSite(3);
  t.after(() => site.server.close());
  const firecrawlFetcher = async () => { throw new DOMException('The operation timed out.', 'TimeoutError'); };
  const out = await runCrawl({ start_urls: [site.base + '/spa'], profile: 'vehicle', include_patterns: [site.base + '/spa/item/*'] }, policyWith('http://127.0.0.1:9'), { firecrawlFetcher });
  assert.equal(out.stats.records, 0);
  assert.equal(out.firecrawl.pages_rendered, 0);
  assert.equal(out.firecrawl.failures.length, 3);
  assert.ok(out.firecrawl.failures.every(f => f.outcome === 'timeout'));
  assert.ok(out.limitations.some(l => /Firecrawl failed for 3 page/.test(l) && l.includes('timeout')), JSON.stringify(out.limitations));
  assert.ok(!JSON.stringify(out).includes(KEY));
});

test('Firecrawl error responses: 500 and 429 are recorded as limitations, not crashes', async t => {
  const site = await startSite(2);
  t.after(() => site.server.close());
  for (const [status, outcome] of [[500, 'http_500'], [429, 'rate_limited']]) {
    const fc = http.createServer((req, res) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end('{"success":false}'); });
    const base = await listen(fc);
    try {
      const out = await runCrawl({ start_urls: [site.base + '/spa'], profile: 'vehicle', include_patterns: [site.base + '/spa/item/*'] }, policyWith(base));
      assert.equal(out.stats.records, 0);
      assert.equal(out.firecrawl.failures.length, 2);
      assert.ok(out.firecrawl.failures.every(f => f.outcome === outcome));
      assert.ok(out.limitations.some(l => l.includes('Firecrawl failed') && l.includes(outcome)), JSON.stringify(out.limitations));
    } finally { fc.close(); }
  }
});

test('a healthy Firecrawl adds no failure limitation', async t => {
  const site = await startSite(2); const fc = await startFirecrawl(site);
  t.after(() => { site.server.close(); fc.server.close(); });
  const out = await runCrawl({ start_urls: [site.base + '/spa'], profile: 'vehicle', include_patterns: [site.base + '/spa/item/*'] }, policyWith(fc.base));
  assert.ok(!out.limitations.some(l => l.includes('Firecrawl failed')));
});

test('a rendered page that ends up on a private or off-site address is refused', async t => {
  const site = await startSite(2); const fc = await startFirecrawl(site, { finalUrl: 'http://169.254.169.254/latest/' });
  t.after(() => { site.server.close(); fc.server.close(); });
  const out = await runCrawl({ start_urls: [site.base + '/spa'], profile: 'vehicle', include_patterns: [site.base + '/spa/item/*'] }, policyWith(fc.base));
  assert.equal(out.stats.records, 0);
  assert.ok(out.refused.some(r => r.reason === 'private_address'), JSON.stringify(out.refused));
});

test('mode=map seeds the crawl from Firecrawl /v2/map, same site only', async t => {
  const site = await startSite(5); const fc = await startFirecrawl(site);
  t.after(() => { site.server.close(); fc.server.close(); });
  const out = await runCrawl({ start_urls: [site.base + '/spa'], mode: 'map', profile: 'vehicle', include_patterns: [site.base + '/spa/item/*'], exclude_patterns: [site.base + '/spa/item/5'] }, policyWith(fc.base));
  assert.equal(fc.calls.map.length, 1);
  assert.equal(out.stats.records, 4, JSON.stringify(out.firecrawl));
  assert.ok(!out.records.some(r => r.listing_url.endsWith('/item/5')));
  assert.ok(out.firecrawl.map_urls_found >= 5);
  assert.equal(fc.calls.v1, 0, 'no calls to the removed Firecrawl /v1 endpoints');
  assert.equal(fc.calls.maxAge, 0, 'renders ask Firecrawl v2 for a fresh page, not its cache');
});

test('mode=map: a /v2/map timeout or transport error fails the crawl with a discovery message, not a render failure', async t => {
  const site = await startSite(3); const fc = await startFirecrawl(site);
  t.after(() => { site.server.close(); fc.server.close(); });
  for (const [error, outcome] of [[new DOMException('The operation timed out.', 'TimeoutError'), 'map_timeout'], [new TypeError('fetch failed'), 'map_transport_error']]) {
    // Only /v2/map fails; /v2/scrape still reaches the fake Firecrawl.
    const firecrawlFetcher = async (url, init) => { if (String(url).endsWith('/v2/map')) throw error; return fetch(url, init); };
    const out = await runCrawl({ start_urls: [site.base + '/spa'], mode: 'map', profile: 'vehicle', include_patterns: [site.base + '/spa/item/*'] }, policyWith(fc.base), { firecrawlFetcher });
    assert.deepEqual(out.firecrawl.failures.filter(f => f.outcome.startsWith('map_')), [{ url: site.base + '/spa', outcome }], JSON.stringify(out.firecrawl));
    assert.equal(out.firecrawl.map_urls_found, 0);
    // Map mode falls back to the start URL as its only seed and does not follow its links, so nothing is found;
    // that is reported as a failed crawl with a discovery message, not as no_records or a render failure.
    assert.equal(out.stats.pages_fetched, 1);
    assert.equal(out.stats.records, 0);
    assert.equal(out.status, 'failed');
    assert.ok(out.limitations.some(l => l === `Firecrawl /v2/map failed for 1 start URL(s) (${outcome}); those sites' URLs were not discovered, so only the start URL(s) were crawled, without following links.`), JSON.stringify(out.limitations));
    assert.ok(!out.limitations.some(l => l.includes('were not rendered')), JSON.stringify(out.limitations));
    assert.ok(!JSON.stringify(out).includes(KEY));
  }
});

test('mode=map: after a map failure, fallback wording depends on whether any mapped links pass include_patterns', async t => {
  const site = await startSite(3); const fc = await startFirecrawl(site);
  t.after(() => { site.server.close(); fc.server.close(); });
  const start_urls = [site.base + '/static', site.base + '/spa'];
  const firecrawlFetcher = async (url, init) => {
    if (String(url).endsWith('/v2/map') && JSON.parse(init.body).url === start_urls[0]) throw new TypeError('fetch failed');
    return fetch(url, init);
  };
  const message = "Firecrawl /v2/map failed for 1 start URL(s) (map_transport_error); those sites' URLs were not discovered";
  for (const [pattern, fallback] of [['/static/item/*', true], ['/spa/item/*', false]]) {
    const out = await runCrawl({ start_urls, mode: 'map', profile: 'vehicle', include_patterns: [site.base + pattern] }, policyWith(fc.base), { firecrawlFetcher });
    assert.ok(out.firecrawl.map_urls_found > 0);
    assert.equal(out.stats.pages_fetched, fallback ? 2 : 3);
    assert.equal(out.limitations.find(l => l.startsWith('Firecrawl /v2/map failed')),
      fallback ? message + ', so only the start URL(s) were crawled, without following links.' : message + '.');
  }
});

test('per-crawl render budget is enforced', async t => {
  const site = await startSite(6); const fc = await startFirecrawl(site);
  t.after(() => { site.server.close(); fc.server.close(); });
  const out = await runCrawl({ start_urls: [site.base + '/spa'], profile: 'vehicle', include_patterns: [site.base + '/spa/item/*'], concurrency: 1 }, policyWith(fc.base, { FIRECRAWL_MAX_RENDERS: '2' }));
  assert.equal(fc.calls.scrape.length, 2);
  assert.equal(out.stats.records, 2);
  assert.equal(out.firecrawl.render_budget_skips, 4);
});

test('capture: a Firecrawl page stores the rendered HTML, marked rendered, hashed, with the requested and final URL', async t => {
  const site = await startSite(2); const fc = await startFirecrawl(site);
  const dir = await mkdtemp(join(tmpdir(), 'capture-test-'));
  t.after(() => { site.server.close(); fc.server.close(); rm(dir, { recursive: true, force: true }); });
  const out = await runCrawl({ start_urls: [site.base + '/spa/item/1'], mode: 'page', render: 'always', capture: true }, policyWith(fc.base, { CRAWL_CAPTURE_DIR: dir }), { clientId: 'tok_test' });
  const rec = out.records[0];
  assert.equal(rec.fetched_via, 'firecrawl');
  const body = await readFile(join(dir, rec.capture_id + '.body'));
  assert.deepEqual(body, Buffer.from(page(site.inv[0]), 'utf8'));
  assert.equal(rec.sha256, createHash('sha256').update(body).digest('hex'));
  const meta = JSON.parse(await readFile(join(dir, rec.capture_id + '.json'), 'utf8'));
  assert.equal(meta.rendered, true); assert.equal(meta.fetch_method, 'firecrawl');
  assert.equal(meta.url, site.base + '/spa/item/1'); assert.equal(meta.requested_url, site.base + '/spa/item/1');
  assert.equal(meta.http_status, 200);
});

test('capture: a page recovered through Firecrawl after plain HTTP failed is captured and marked recovered', async t => {
  const site = await startSite(2); const fc = await startFirecrawl(site);
  const dir = await mkdtemp(join(tmpdir(), 'capture-test-'));
  t.after(() => { site.server.close(); fc.server.close(); rm(dir, { recursive: true, force: true }); });
  const out = await runCrawl({ start_urls: [site.base + '/blocked/item/1'], mode: 'page', capture: true }, policyWith(fc.base, { CRAWL_CAPTURE_DIR: dir }));
  const meta = JSON.parse(await readFile(join(dir, out.records[0].capture_id + '.json'), 'utf8'));
  assert.equal(meta.recovered, true); assert.equal(meta.rendered, true);
});

// A site that answers `status` to plain HTTP on every page but robots.txt; Firecrawl gets `rendered(url)`.
async function errorSite(t, status, body, rendered) {
  const server = http.createServer((req, res) => {
    const robots = req.url === '/robots.txt';
    res.writeHead(robots ? 200 : status(req.url), { 'content-type': robots ? 'text/plain' : 'text/html' }); res.end(robots ? 'User-agent: *\nAllow: /\n' : body);
  });
  const base = await listen(server); t.after(() => { server.closeAllConnections(); server.close(); });
  const scraped = [];
  const firecrawlFetcher = async (_u, init) => { const { url } = JSON.parse(init.body); scraped.push(url); return Response.json({ success: true, data: rendered(url) }); };
  return { base, scraped, firecrawlFetcher };
}
const SHELL = '<!doctype html><html><head><title>Loading…</title><script src="/app.js"></script></head><body><div id="root"></div></body></html>';

test('config: slashes at the end of FIRECRAWL_URL are dropped, in linear time', () => {
  for (const [given, url] of [['http://fc.test:3002', 'http://fc.test:3002'], [' http://fc.test/// ', 'http://fc.test'], ['http://fc.test/base/', 'http://fc.test/base'], ['///', null]]) assert.equal(firecrawlPolicy({ FIRECRAWL_URL: given })?.url ?? null, url);
  const long = 'http://fc.test/' + '/'.repeat(200_000) + 'x'; const from = Date.now();
  assert.equal(firecrawlPolicy({ FIRECRAWL_URL: long }).url, long);
  assert.ok(Date.now() - from < 3_000, 'took ' + (Date.now() - from) + ' ms');   // the regex it replaced took over 10 s
});

test('a 404 page is a record only when Firecrawl gets the real page', async t => {
  const real = await errorSite(t, () => 404, SHELL, url => ({ rawHtml: '<title>Real page</title><p>Built by JavaScript</p>', metadata: { url, statusCode: 200 } }));
  const got = await runCrawl({ start_urls: [real.base + '/a'], mode: 'page' }, policyWith('http://127.0.0.1:1'), { firecrawlFetcher: real.firecrawlFetcher });
  assert.deepEqual(got.records.map(r => [r.title, r.fetched_via]), [['Real page', 'firecrawl']]);
  assert.deepEqual(got.failures, []); assert.equal(got.stats.pages_fetched, 1); assert.equal(got.firecrawl.http_failures_recovered, 1);

  const gone = await errorSite(t, () => 404, SHELL, url => ({ rawHtml: '<title>Not found</title>', metadata: { url, statusCode: 404 } }));
  for (const render of ['auto', 'always']) {
    const out = await runCrawl({ start_urls: [gone.base + '/a'], mode: 'page', render }, policyWith('http://127.0.0.1:1'), { firecrawlFetcher: gone.firecrawlFetcher });
    assert.deepEqual(out.records, []); assert.deepEqual(out.failures, [{ url: gone.base + '/a', error: 'http_404' }]);
    assert.equal(out.stats.pages_fetched, 0); assert.equal(out.firecrawl.http_failures_recovered, 0);
  }
  const plain = await errorSite(t, () => 404, `<title>Not found</title><p>${'This page does not exist. '.repeat(20)}</p>`, () => assert.fail('an ordinary 404 page costs no render'));
  const out = await runCrawl({ start_urls: [plain.base + '/a'], mode: 'page' }, policyWith('http://127.0.0.1:1'), { firecrawlFetcher: plain.firecrawlFetcher });
  assert.deepEqual(plain.scraped, []); assert.deepEqual(out.failures, [{ url: plain.base + '/a', error: 'http_404' }]);
});

test('links from a page recovered through Firecrawl do not take the crawl over max_pages', async t => {
  const links = Array.from({ length: 20 }, (_, i) => `<a href="/p${i}">p</a>`).join('');
  // Every page repeats the same links, like a site's menu: they lead to pages that are being fetched or are done.
  const s = await errorSite(t, url => (url === '/' ? 403 : 200), `<title>Page</title><p>${'Some words. '.repeat(30)}</p>${links}`, url => ({ rawHtml: '<title>Start</title>' + links, metadata: { url, statusCode: 200 } }));
  for (const concurrency of [1, 2, 5]) {
    const out = await runCrawl({ start_urls: [s.base + '/'], max_pages: 6, concurrency }, policyWith('http://127.0.0.1:1'), { firecrawlFetcher: s.firecrawlFetcher });
    assert.equal(out.stats.pages_fetched, 6, `concurrency ${concurrency}`); assert.equal(out.stats.records, 6); assert.equal(out.stats.stopped, 'max_pages');
  }
});

test('stopped is max_pages when the limit left pages out, also when 404 pages used places after a recovered start page', async t => {
  const page = links => `<title>Page</title><p>${'Some words. '.repeat(30)}</p>${links}`;
  const links = n => Array.from({ length: n }, (_, i) => `<a href="/p${i}">p</a>`).join('');
  const s = await errorSite(t, url => (url === '/' ? 403 : url === '/p2' ? 404 : 200), page(''), url => ({ rawHtml: page(links(20)), metadata: { url, statusCode: 200 } }));
  for (const concurrency of [1, 3, 5]) {
    const out = await runCrawl({ start_urls: [s.base + '/'], max_pages: 6, concurrency }, policyWith('http://127.0.0.1:1'), { firecrawlFetcher: s.firecrawlFetcher });
    assert.equal(out.stats.pages_fetched, 5, `concurrency ${concurrency}`); assert.equal(out.stats.stopped, 'max_pages', `concurrency ${concurrency}`);
    const all = await runCrawl({ start_urls: [s.base + '/'], max_pages: 21, concurrency }, policyWith('http://127.0.0.1:1'), { firecrawlFetcher: s.firecrawlFetcher });
    assert.equal(all.stats.pages_fetched, 20); assert.equal(all.stats.stopped, null, 'every page was fetched');
  }
});

test('a page from Firecrawl that cannot be read fails alone; the rest of the crawl comes back', async t => {
  const ok = '<html><body><h1>Fine</h1><p>Some words.</p></body></html>'; const deep = '<html><body>' + '<div>'.repeat(8000);
  const site = http.createServer((q, r) => { if (q.url === '/robots.txt') { r.statusCode = 404; return r.end(); } if (q.url === '/blocked') { r.statusCode = 403; return r.end(); } r.setHeader('content-type', 'text/html'); r.end(q.url === '/deep' ? deep : ok); });
  await new Promise(done => site.listen(0, '127.0.0.1', done)); t.after(() => site.close()); const base = `http://127.0.0.1:${site.address().port}`;
  const firecrawlFetcher = async (_u, { body }) => { const { url } = JSON.parse(body); return Response.json({ success: true, data: { rawHtml: url.endsWith('/fine') ? ok : deep, metadata: { url, statusCode: 200 } } }); };
  for (const render of ['auto', 'always']) {
    const out = await runCrawl({ start_urls: ['/fine', '/deep', '/blocked'].map(p => base + p), mode: 'page', render }, crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', FIRECRAWL_URL: base }), { firecrawlFetcher });
    assert.deepEqual(out.records.map(r => r.url), [base + '/fine'], render);
    assert.deepEqual(out.failures.map(f => f.url).sort(), [base + '/blocked', base + '/deep'], render);
    assert.equal(out.firecrawl.http_failures_recovered, 0, render);
  }
});
