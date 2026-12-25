import test from 'node:test';
import http from 'node:http';
import { queryObjects } from 'node:v8';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { load } from 'cheerio';
import { CheerioCrawler } from '@crawlee/cheerio';
import { KeyValueStore } from '@crawlee/core';
import { startFixture, makeVin } from './fixture-site.mjs';
import { runCrawl, crawlPolicy, releasableClient, LimitedClient, validateRequest, BadRequest } from '../src/crawl.mjs';
import { createServer, memory } from '../src/server.mjs';
import { storeFor } from '../src/capture.mjs';
import { checkUrl, isPrivateIp, UrlRefused } from '../src/ssrf.mjs';
import { parsePrice, parseMileage, vinChecksumValid, extractVehicle, extractGeneric } from '../src/extract.mjs';

const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_MAX_SECONDS: '60' });

test('normalizers handle common formats', () => {
  assert.equal(parsePrice('$32,995'), 32995);
  assert.equal(parsePrice('32995 USD'), 32995);
  assert.equal(parsePrice('Call for price'), null);
  assert.equal(parseMileage('32.9k mi'), 32900);
  assert.equal(parseMileage({ value: 41000 }), 41000);
  assert.ok(vinChecksumValid(makeVin(3)));
  assert.equal(vinChecksumValid('1HGCM82633A00435X'), false);
});

test('ssrf guard refuses private, odd-port and non-http targets', async () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '169.254.169.254', '192.168.1.1', '::1', '::ffff:10.0.0.1', 'fd00::1', '100.64.0.1']) assert.ok(isPrivateIp(ip), ip);
  // Hex and IPv4-compatible forms (what WHATWG URL produces for [::ffff:127.0.0.1]).
  for (const ip of ['::ffff:7f00:1', '::ffff:a00:1', '::ffff:a9fe:a9fe', '::7f00:1', '0:0:0:0:0:ffff:c0a8:101', '::ffff:127.0.0.1']) assert.ok(isPrivateIp(ip), ip);
  // Dotted IPv4-compatible form, as Node's resolver writes ::7f00:1 (net.SocketAddress, dns.lookup).
  for (const ip of ['::127.0.0.1', '::169.254.169.254', '::10.0.0.1', '::0.0.0.0']) assert.ok(isPrivateIp(ip), ip);
  for (const ip of ['::ffff:808:808', '2606:4700::1111']) assert.ok(!isPrivateIp(ip), ip);
  assert.equal(isPrivateIp('93.184.216.34'), false);
  const reason = async (u, pol = {}, res) => { try { await checkUrl(u, pol, res); return 'ok'; } catch (e) { assert.ok(e instanceof UrlRefused); return e.reason; } };
  assert.equal(await reason('file:///etc/passwd'), 'scheme_not_allowed');
  assert.equal(await reason('http://169.254.169.254/latest'), 'private_address');
  for (const u of ['http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/latest', 'http://[::127.0.0.1]/']) assert.equal(await reason(u), 'private_address', u);
  assert.equal(await reason('http://localhost/'), 'private_host');
  assert.equal(await reason('https://example.com:8080/'), 'port_not_allowed');
  assert.equal(await reason('https://user:pw@example.com/'), 'credentials_in_url');
  assert.equal(await reason('https://rebind.test/', {}, async () => [{ address: '10.0.0.5' }]), 'private_address');
  for (const address of ['::127.0.0.1', '::169.254.169.254']) assert.equal(await reason('https://aaaa.test/', {}, async () => [{ address }]), 'private_address', address);
  assert.equal(await reason('https://public.test/', {}, async () => [{ address: '93.184.216.34' }]), 'ok');
});

test('request validation caps sizes', () => {
  assert.throws(() => validateRequest({}, policy), BadRequest);
  assert.throws(() => validateRequest({ start_urls: ['http://a'], max_pages: 10_000 }, policy), BadRequest);
  assert.throws(() => validateRequest({ start_urls: ['http://a'], profile: 'x' }, policy), BadRequest);
  assert.equal(validateRequest({ url: 'http://a' }, policy).max_pages, 50);
});

test('vehicle crawl of fixture: all markup styles, sold, call-for-price, duplicate, robots, off-site', async t => {
  const { server, inv, base } = await startFixture();
  t.after(() => server.close());
  const out = await runCrawl({ start_urls: [base + '/inventory'], mode: 'crawl', profile: 'vehicle', include_patterns: [base + "/inventory/*"], max_pages: 40, max_depth: 3 }, policy);
  assert.equal(out.stats.records, inv.length, JSON.stringify(out.stats));
  assert.equal(out.stats.duplicates, 1);
  assert.ok(!out.records.some(r => r.listing_url.includes('/private/')));
  let correct = 0, total = 0;
  for (const truth of inv) {
    const rec = out.records.find(r => r.listing_url.endsWith('/inventory/' + truth.id));
    assert.ok(rec, 'missing listing ' + truth.id);
    for (const f of ['vin', 'year', 'make', 'model', 'trim', 'price', 'mileage', 'exterior_color', 'status']) {
      total++; if (rec[f] === truth[f]) correct++; else t.diagnostic(`#${truth.id} ${truth.style} ${f}: got ${rec[f]} want ${truth[f]}`);
    }
  }
  const acc = correct / total; t.diagnostic(`field accuracy ${(acc * 100).toFixed(1)}% (${correct}/${total}) in ${out.stats.seconds}s`);
  assert.ok(acc >= 0.98, 'accuracy ' + acc);
  const cfp = out.records.find(r => r.listing_url.endsWith('/inventory/6'));
  assert.deepEqual(cfp.missing_required, ['price']);
  assert.ok(out.records.filter(r => r.vin).every(r => r.vin_checksum_valid));
  assert.equal(out.records.find(r => r.listing_url.endsWith('/inventory/1')).extractor.vin, 'jsonld');
  assert.equal(out.records.find(r => r.listing_url.endsWith('/inventory/2')).extractor.vin, 'microdata');
  assert.equal(out.records.find(r => r.listing_url.endsWith('/inventory/3')).extractor.vin, 'selector');
});

test('crawl stops at max_pages and reports the page limit', async t => {
  const { server, base } = await startFixture({ duplicate: false });
  t.after(() => server.close());
  const fetched = [];
  server.on('request', req => { if (req.url !== '/robots.txt') fetched.push(req.url); });
  const out = await runCrawl({ start_urls: [base + '/inventory'], max_pages: 3, concurrency: 1 }, policy);
  assert.equal(fetched.length, 3);
  assert.equal(out.stats.pages_fetched, 3);
  assert.equal(out.records.length, 3);
  assert.deepEqual(out.failures, []);
  assert.equal(out.stats.stopped, 'max_pages');
});

test('crawl stops at the time budget and reports it instead of the page limit', { timeout: 10_000 }, async t => {
  const { server, base } = await startFixture({ duplicate: false, delayMs: 250 });
  t.after(() => server.close());
  const fetched = [];
  server.on('request', req => { if (req.url !== '/robots.txt') fetched.push(req.url); });
  const shortPolicy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_MAX_SECONDS: '0.1' });
  const out = await runCrawl({ start_urls: [base + '/inventory'], max_pages: 3, concurrency: 1 }, shortPolicy);
  // Stopping is graceful: a page already in flight may finish, but queued pages must not start.
  assert.ok(fetched.length <= 1, JSON.stringify(fetched));
  assert.ok(out.stats.pages_fetched <= 1, JSON.stringify(out.stats));
  assert.equal(out.records.length, out.stats.pages_fetched);
  assert.deepEqual(out.failures, []);
  assert.ok(out.stats.seconds >= shortPolicy.maxSeconds);
  assert.equal(out.stats.stopped, 'time_budget');
});

test('sitemap mode reaches every listing without following links', async t => {
  const { server, inv, base } = await startFixture({ duplicate: false });
  t.after(() => server.close());
  const out = await runCrawl({ start_urls: [base + '/'], mode: 'sitemap', profile: 'vehicle', max_pages: 50 }, policy);
  assert.equal(out.stats.records, inv.length);
  assert.equal(out.stats.stopped, null);
});

test('sitemap mode follows a sitemap index to child sitemaps without following page links', async t => {
  const children = new Map([
    ['/sitemap-a.xml', ['/pages/1', '/pages/2']],
    ['/sitemap-b.xml', ['/pages/3']],
  ]);
  const pages = [...children.values()].flat();
  const fetched = [];
  const server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('User-agent: *\nAllow: /\n'); }
    fetched.push(req.url);
    if (req.url === '/sitemap.xml' || children.has(req.url)) {
      const index = req.url === '/sitemap.xml';
      const tag = index ? 'sitemapindex' : 'urlset';
      const entry = index ? 'sitemap' : 'url';
      const paths = index ? [...children.keys()] : children.get(req.url);
      res.writeHead(200, { 'content-type': 'application/xml' });
      return res.end(`<?xml version="1.0"?><${tag} xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${paths.map(p => `<${entry}><loc>http://${req.headers.host}${p}</loc></${entry}>`).join('')}</${tag}>`);
    }
    if (pages.includes(req.url)) {
      res.writeHead(200, { 'content-type': 'text/html' });
      return res.end(`<html><head><title>Page ${req.url}</title></head><body><a href="/not-in-sitemap">Other page</a></body></html>`);
    }
    res.writeHead(404); res.end();
  });
  t.after(() => server.close());
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const out = await runCrawl({ start_urls: [base + '/'], mode: 'sitemap', max_pages: 10 }, policy);
  assert.equal(out.status, 'ok');
  assert.deepEqual(out.records.map(r => r.url).sort(), pages.map(p => base + p).sort());
  assert.deepEqual(fetched.sort(), ['/sitemap.xml', ...children.keys(), ...pages].sort());
  assert.equal(out.stats.pages_fetched, pages.length);
  assert.equal(out.stats.stopped, null);
  assert.deepEqual(out.failures, []);
  assert.deepEqual(out.refused, []);
});

test('generic profile returns title, text and product fields', () => {
  const $ = load('<html><head><title>T</title><script type="application/ld+json">{"@type":"Product","name":"Widget","sku":"W1","offers":{"price":"19.99","priceCurrency":"GBP","availability":"https://schema.org/InStock"}}</script></head><body><main><p>Hello   world</p></main></body></html>');
  const r = extractGeneric($, 'https://shop.test/w');
  assert.equal(r.product.price, 19.99); assert.equal(r.product.currency, 'GBP'); assert.equal(r.product.availability, 'available');
  assert.equal(r.text, 'Hello world');
});

test('HTTP server: POST /v1/crawl rejects invalid requests before crawling', async t => {
  const token = 'x'.repeat(32);
  const crawl = t.mock.fn(async () => ({ status: 'ok' }));
  const srv = createServer({ env: { CRAWL_TOKEN: token }, crawl });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}/v1/crawl`;
  const body = JSON.stringify({ start_urls: ['https://example.test/'] });
  const cases = [
    { name: 'missing bearer token', auth: null, status: 401, error: 'unauthorized' },
    { name: 'wrong bearer token', auth: 'Bearer wrong', status: 401, error: 'unauthorized' },
    { name: 'body over 64 KB', body: JSON.stringify({ padding: 'x'.repeat(64 * 1024) }), status: 413, error: 'body_too_large' },
    { name: 'non-JSON content type', type: 'text/plain', status: 415, error: 'json_required' },
    { name: 'invalid JSON', body: '{"start_urls":', status: 400, error: 'invalid_json' },
  ];
  for (const c of cases) {
    await t.test(c.name, async () => {
      const headers = { 'content-type': c.type ?? 'application/json' };
      if (c.auth !== null) headers.authorization = c.auth ?? 'Bearer ' + token;
      const res = await fetch(url, { method: 'POST', headers, body: c.body ?? body });
      assert.equal(res.status, c.status);
      assert.deepEqual(await res.json(), { error: c.error });
      assert.equal(crawl.mock.callCount(), 0);
    });
  }
});

test('HTTP server: POST /v1/crawl returns 429 when the queue is full', { timeout: 10_000 }, async t => {
  let release;
  const gate = new Promise(r => { release = r; });
  const crawl = t.mock.fn(async () => { await gate; return { status: 'ok' }; });
  const srv = createServer({ env: { CRAWL_TOKEN: 'x'.repeat(32) }, crawl });
  const pending = [];
  t.after(async () => {
    release();
    await Promise.allSettled(pending);
    srv.closeAllConnections();
    await new Promise(r => srv.close(r));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  const post = () => fetch(url + '/v1/crawl', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + 'x'.repeat(32) },
    body: JSON.stringify({ start_urls: ['https://example.test/'] }),
    signal: AbortSignal.timeout(5_000),
  });
  // Hold one crawl open and fill the default two queued slots before sending another.
  for (let i = 0; i < 3; i++) pending.push(post());
  const deadline = Date.now() + 5_000;
  while (true) {
    const health = await fetch(url + '/healthz', { signal: AbortSignal.timeout(5_000) });
    const state = await health.json();
    if (state.running === 1 && state.queued === 2) break;
    assert.ok(Date.now() < deadline, 'one crawl should be running with two requests queued');
    await delay(10);
  }
  assert.equal(crawl.mock.callCount(), 1);
  const busy = await post();
  assert.equal(busy.status, 429);
  assert.deepEqual(await busy.json(), { error: 'busy', retry_after_s: 30 });
  assert.equal(crawl.mock.callCount(), 1);
  release();
  for (const res of await Promise.all(pending)) {
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { status: 'ok' });
  }
  assert.equal(crawl.mock.callCount(), 3);
});

test('HTTP server: auth, validation and crawl', async t => {
  const { server: fx, base } = await startFixture({ n: 3, duplicate: false });
  const env = { CRAWL_TOKEN: 'x'.repeat(32), CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' };
  const srv = createServer({ env }); await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); fx.close(); });
  const url = `http://127.0.0.1:${srv.address().port}`;
  const post = (body, auth = 'Bearer ' + 'x'.repeat(32)) => fetch(url + '/v1/crawl', { method: 'POST', headers: { 'content-type': 'application/json', authorization: auth }, body: JSON.stringify(body) });
  assert.equal((await fetch(url + '/healthz')).status, 200);
  assert.equal((await post({}, 'Bearer wrong')).status, 401);
  assert.equal((await post({ start_urls: [] })).status, 400);
  const refused = await post({ start_urls: ['http://169.254.169.254/'] });
  assert.equal(refused.status, 400); assert.equal((await refused.json()).reason, 'private_address');
  const mixed = await post({ start_urls: [base + '/inventory', 'http://10.0.0.5/x'] });
  assert.equal(mixed.status, 400);
  const mixedBody = await mixed.json();
  assert.equal(mixedBody.error, 'url_refused');
  assert.deepEqual(mixedBody.refused, [{ url: 'http://10.0.0.5/x', reason: 'private_address' }]);
  const ok = await post({ start_urls: [base + '/inventory'], profile: 'vehicle', include_patterns: [base + "/inventory/*"] });
  assert.equal(ok.status, 200); assert.equal((await ok.json()).stats.records, 3);
});

test('ssrf guard refuses a start URL that redirects to a loopback host', async t => {
  let trapHits = 0;
  const trap = http.createServer((req, res) => { trapHits++; res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>internal</title><h1>secret</h1>'); });
  await new Promise(r => trap.listen(0, '127.0.0.1', r));
  const trapPort = trap.address().port;
  const redirector = http.createServer((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(404); return res.end(); }
    res.writeHead(302, { location: `http://localhost:${trapPort}/admin` }); res.end();
  });
  await new Promise(r => redirector.listen(0, '127.0.0.1', r));
  t.after(() => { redirector.close(); trap.close(); });
  const start = `http://127.0.0.1:${redirector.address().port}/`;
  const out = await runCrawl({ start_urls: [start], mode: 'page', max_pages: 5 }, policy);
  assert.equal(out.stats.records, 0, JSON.stringify(out));
  assert.deepEqual(out.records, []);
  const refusal = [...(out.refused || []), ...(out.failures || [])].find(x => /private_host|port_not_allowed|private_address/.test(x.reason || x.error || ''));
  t.diagnostic("trap hits: " + trapHits);
  assert.ok(refusal, 'expected a refusal: ' + JSON.stringify({ refused: out.refused, failures: out.failures }));
});

test('non-HTML responses are reported as clean failures, not extraction errors', async t => {
  const server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') { res.writeHead(404); return res.end(); }
    const status = req.url === '/missing.json' ? 404 : 200;
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: status === 404 ? 'not found' : null, ok: status === 200 }));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const missing = await runCrawl({ start_urls: [base + '/missing.json'], mode: 'page', render: 'never' }, policy);
  assert.deepEqual(missing.failures, [{ url: base + '/missing.json', error: 'http_404' }]);
  const ok = await runCrawl({ start_urls: [base + '/data.json'], mode: 'page', render: 'never' }, policy);
  assert.deepEqual(ok.failures, [{ url: base + '/data.json', error: 'non_html' }]);
  assert.ok(![...missing.failures, ...ok.failures].some(f => /is not a function/.test(f.error)));
});

test('an HTML error page (404, 410) is a failure, not a record, and its links are not followed', async t => {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    if (req.url === '/robots.txt') { res.writeHead(404); return res.end(); }
    const status = { '/gone': 410, '/missing': 404 }[req.url] ?? 200;
    res.writeHead(status, { 'content-type': 'text/html' });
    res.end(`<title>Page ${status}</title><h1>2020 Ford Bronco</h1><p>$21,000, 9,000 miles</p>` + (req.url === '/' ? '<a href="/missing">a</a><a href="/gone">b</a><a href="/fine">c</a>' : status === 200 ? '' : '<a href="/from-error-page">home</a>'));
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  for (const profile of ['generic', 'vehicle']) {
    const out = await runCrawl({ start_urls: [base + '/'], profile, listings_only: false, max_depth: 3 }, policy);
    assert.deepEqual(out.records.map(r => r.url ?? r.listing_url).sort(), [base + '/', base + '/fine'], profile);
    assert.deepEqual(out.failures.sort((a, b) => a.url.localeCompare(b.url)), [{ url: base + '/gone', error: 'http_410' }, { url: base + '/missing', error: 'http_404' }]);
    assert.equal(out.stats.pages_fetched, 2); assert.equal(out.status, 'partial');
  }
  assert.ok(!hits.includes('/from-error-page'));
  const only = await runCrawl({ start_urls: [base + '/missing'], mode: 'page' }, policy);
  assert.equal(only.status, 'failed'); assert.deepEqual(only.records, []);
});

test('a site with exactly max_pages pages is crawled without a pause for every page', async t => {
  // Three levels; every page links to the next level and back to all pages above it, like a menu.
  const levels = [['/'], ['/a1', '/a2', '/a3', '/a4', '/a5', '/a6'], ['/b1', '/b2', '/b3', '/b4'], ['/c1', '/c2', '/c3', '/c4']];
  const pages = Object.fromEntries(levels.flatMap((level, d) => level.map(u => [u, [...(levels[d + 1] ?? []), ...levels.slice(0, d + 1).flat()].map(l => `<a href="${l}">p</a>`).join('')])));
  const server = http.createServer((req, res) => {
    if (req.url === '/robots.txt') return res.end('');
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<title>Page</title><p>${'Some words. '.repeat(30)}</p>${pages[req.url]}`);
  }).listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const start = `http://127.0.0.1:${server.address().port}/`; const local = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const timed = async max_pages => { const t0 = Date.now(); const out = await runCrawl({ start_urls: [start], max_pages, max_depth: 3, concurrency: 1 }, local); assert.equal(out.stats.pages_fetched, 15); return Date.now() - t0; };
  const roomy = await timed(100); const exact = await timed(15);
  assert.ok(exact < roomy * 2 + 3000, `${exact} ms at the limit, ${roomy} ms without one`);
});

test('a finished crawl does not stay in memory', async t => {
  const { server, base } = await startFixture(); t.after(() => server.close());
  const count = () => queryObjects(CheerioCrawler, { format: 'count' }) + queryObjects(KeyValueStore, { format: 'count' });   // collects garbage first
  for (let i = 0; i < 4; i++) await runCrawl({ start_urls: [base + '/inventory'], max_pages: 3, max_depth: 1 }, policy);
  // Timers can hold a crawl that just ended a little longer, and Crawlee keeps one object of the last crawl.
  let left; for (let i = 0; i < 60 && (left = count()) > 1; i++) await delay(1000);
  assert.ok(left <= 1, `${left} objects of finished crawls are still in memory`);
});

test('a download that outlasts its crawl is ended with it; time limits and cancelling still work', async t => {
  const server = http.createServer((req, res) => { res.write('#'); const timer = setInterval(() => res.write('#'), 20); res.on('close', () => { clearInterval(timer); server.emit('ended'); }); }).listen(0, '127.0.0.1');
  await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/`; const start = (client, options) => client.sendRequest(new Request(url), options);
  const stopped = { 'the crawl ends': [{ timeoutMillis: 60_000 }, client => client.release()], 'its time is up': [{ timeoutMillis: 300 }, () => {}] };
  const cancel = new AbortController(); stopped['it is cancelled'] = [{ signal: cancel.signal, timeoutMillis: 60_000 }, () => cancel.abort(Error('stop'))];
  for (const [why, [options, act]] of Object.entries(stopped)) {
    const client = releasableClient(); const ended = once(server, 'ended', { signal: AbortSignal.timeout(10_000) });
    const response = await start(client, options); const body = assert.rejects(response.text(), why); act(client);
    await ended; await body; client.release();
  }
  await assert.rejects(start(releasableClient(), { signal: cancel.signal }), /stop/);
  const over = releasableClient(); over.release(); await assert.rejects(start(over, {}), /crawl is over/);
});

test('a site that never answers does not hold the connection after the time limit', async t => {
  const server = http.createServer(() => {}).listen(0, '127.0.0.1'); await once(server, 'listening'); t.after(() => { server.closeAllConnections(); server.close(); });
  const closed = new Promise(resolve => server.on('connection', socket => socket.on('close', resolve)));
  const client = releasableClient(new LimitedClient(1000)); const t0 = Date.now();
  await assert.rejects(client.sendRequest(new Request(`http://127.0.0.1:${server.address().port}/`), { timeoutMillis: 200 }), { name: 'TimeoutError' });
  assert.ok(Date.now() - t0 < 900, 'the request ends at its own limit');
  assert.equal(await Promise.race([closed.then(() => 'closed'), delay(10_000, 'open')]), 'closed');
});

test('sitemap mode says how many sitemaps were not read to their end', async t => {
  const child = i => `/sm-${i}.xml`; let count = 12; const gone = new Set(); let pad = ''; let extra = ''; let dead = -2;
  const srv = http.createServer((req, res) => {
    const base = `http://${req.headers.host}`; const i = Number(/^\/sm-(\d+)\.xml$/.exec(req.url)?.[1] ?? -1);
    if (req.url === '/sitemap.xml') return res.end(`<sitemapindex>${Array.from({ length: count }, (_, k) => `<loc>${base + child(k)}</loc>`).join('')}${extra}</sitemapindex>`);
    if (i === dead) return req.socket.destroy();
    if (gone.has(i)) { res.statusCode = 500; return res.end(); }
    if (i >= 0) return res.end(`<urlset>${pad}<loc>${base}/page/${i}</loc></urlset>`);
    if (req.url === '/robots.txt') { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', 'text/html'); res.end('<title>Page</title>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const run = async (max_pages, start = ['/']) => {
    const out = await runCrawl({ start_urls: start.map(p => base + p), mode: 'sitemap', max_pages }, policy);
    return [out.stats.pages_fetched, out.limitations.filter(l => l.includes('sitemap(s)')).map(l => parseInt(l, 10))];
  };
  assert.deepEqual(await run(50), [9, [3]], 'the index and nine of its twelve sitemaps are read');
  assert.deepEqual(await run(5), [5, []], 'the page limit was reached first: stats.stopped tells that');
  assert.deepEqual(await run(50, ['/', '/a']), [9, [3]], 'two start URLs of one site: each sitemap counts once');
  assert.deepEqual(await run(50, ['/', child(9), child(10), child(11)]), [12, []], 'left out for one start URL, read for another');
  count = 4; assert.deepEqual(await run(50), [4, []], 'all read');
  extra = '<loc>https://other.test/sm.xml</loc>'; assert.deepEqual(await run(50), [4, [1]], 'a sitemap on another site'); extra = '';
  dead = 2; assert.deepEqual(await run(50), [2, [2]], 'no connection to the third: the pages of the first two are kept'); dead = -2;
  gone.add(2); assert.deepEqual(await run(50), [3, [1]], 'one answers with an error');
  gone.clear(); count = 1; pad = ' '.repeat(5_000_000); assert.deepEqual(await run(50), [1, [1]], 'cut at 5 MB: only the start URL is left');
});

test('/healthz shows memory as numbers only', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cgroup-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const none = await memory(join(dir, 'absent'));
  assert.deepEqual([none.container_mb, none.limit_mb], [null, null]);
  for (const [f, text] of [['memory.current', '314572800\n'], ['memory.max', '2147483648\n'], ['memory.stat', 'anon 1\ninactive_file 104857600\nactive_file 5\n']]) writeFileSync(join(dir, f), text);
  const some = await memory(dir);
  assert.deepEqual([some.container_mb, some.limit_mb], [200, 2048]);
  assert.ok(some.heap_mb > 0 && some.process_mb >= some.heap_mb);
  writeFileSync(join(dir, 'memory.max'), 'max\n'); assert.equal((await memory(dir)).limit_mb, null);
  const srv = createServer({ env: { CRAWL_TOKEN: 'x'.repeat(32) } }); await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const { memory: m } = await (await fetch(`http://127.0.0.1:${srv.address().port}/healthz`)).json();
  assert.deepEqual(Object.keys(m), ['process_mb', 'heap_mb', 'container_mb', 'limit_mb']);
  for (const v of Object.values(m)) assert.ok(v === null || Number.isInteger(v));
});

// Pages under /slow answer after `slowMs`; the site map lists what `listed` holds.
async function slowSite(t, { slowMs = 60_000, listed = [], mapMs = 0 } = {}) {
  const srv = http.createServer((req, res) => {
    const say = (ms, body) => { const timer = setTimeout(() => res.end(body), ms); res.on('close', () => clearTimeout(timer)); };
    if (req.url === '/robots.txt') { res.statusCode = 404; return res.end(); }
    if (req.url === '/sitemap.xml') return say(mapMs, `<urlset>${listed.map(p => `<loc>http://${req.headers.host}${p}</loc>`).join('')}</urlset>`);
    res.setHeader('content-type', 'text/html');
    if (req.url.startsWith('/slow')) return say(slowMs, '<title>Slow</title>');
    res.end('<title>Home</title><a href="/a">a</a><a href="/slow/1">s</a><a href="/slow/2">s</a>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { base: `http://127.0.0.1:${srv.address().port}` };
}

test('a crawl answers in time: pages still being read are given up and listed, the rest is returned', async t => {
  const site = await slowSite(t); const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const answerBy = Date.now() + 17_000; let tail;
  const out = await runCrawl({ start_urls: [site.base + '/'], mode: 'crawl', max_pages: 20 }, policy, { answerBy, after: p => { tail = p; } });
  assert.ok(Date.now() < answerBy - 3_000, 'answered with time to spare');
  assert.equal(out.stats.stopped, 'time_budget'); assert.equal(out.stats.pages_fetched, 2); assert.equal(out.status, 'partial');
  assert.deepEqual(out.failures, ['/slow/1', '/slow/2'].map(p => ({ url: site.base + p, error: 'not_finished' })));
  assert.ok(out.limitations.some(l => /2 page\(s\) still being read were given up/.test(l)));
  const before = structuredClone(out); const from = Date.now(); await tail;
  assert.ok(Date.now() - from < 3_000, 'cleaned up soon after'); await delay(200);
  assert.deepEqual(out, before, 'nothing is added after the answer');
});

test('finding the pages takes at most half of the time, and without a due time nothing is given up', async t => {
  const site = await slowSite(t, { mapMs: 60_000 }); const quick = await slowSite(t, { slowMs: 3_000, listed: ['/slow/1'] });
  const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_MAX_SECONDS: '1' }); const from = Date.now();
  const [out, free] = await Promise.all([
    runCrawl({ start_urls: [site.base + '/a'], mode: 'sitemap', max_pages: 5 }, policy, { answerBy: from + 19_000 }),
    runCrawl({ start_urls: [quick.base + '/'], mode: 'sitemap', max_pages: 5 }, policy),
  ]);
  assert.deepEqual([out.failures.map(f => f.error), out.stats.pages_fetched], [['sitemap_unavailable'], 1]);
  assert.deepEqual([free.failures, free.stats.pages_fetched], [[], 1]);
});

test('finding pages works whatever the milliseconds left', async t => {
  const site = await slowSite(t, { listed: ['/a'] }); const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', FIRECRAWL_URL: site.base });
  const firecrawlFetcher = async () => Response.json({ success: true, links: [site.base + '/a'] });
  for (const mode of ['sitemap', 'map']) for (let i = 0; i < 12; i++) {
    const out = await runCrawl({ start_urls: [site.base + '/'], mode, render: 'never', max_pages: 3 }, policy, { answerBy: Date.now() + 20_000 + i, firecrawlFetcher });
    assert.deepEqual([out.failures, out.records.map(r => r.url)], [[], [site.base + '/a']], mode);
  }
});

test('a page whose record is ready when the answer is due counts as read, although its capture is not written yet', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'cap-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const site = await slowSite(t); const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_CAPTURE_DIR: dir });
  const store = storeFor(policy.capture); const write = t.mock.method(store, 'write', async () => { await delay(13_000); return { ok: true, meta: { capture_id: 'late' } }; });
  let tail; const out = await runCrawl({ start_urls: [site.base + '/a'], mode: 'page', capture: true }, policy, { answerBy: Date.now() + 17_000, after: p => { tail = p; } });
  assert.equal(write.mock.callCount(), 1); assert.deepEqual([out.failures, out.records.length, out.stats.pages_fetched, out.capture.not_stored], [[], 1, 1, 1]);
  assert.ok(out.limitations.some(l => /1 page\(s\) were still being written when the answer was due/.test(l)));
  const before = structuredClone(out); await tail; await delay(1_500); assert.deepEqual(out, before);
});

test('no Firecrawl render starts or goes on after the answer', async t => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/robots.txt') { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', 'text/html');
    res.end(req.url === '/' ? '<title>Home</title><p>' + 'words '.repeat(60) + [1, 2, 3, 4, 5].map(i => `<a href="/js/${i}">x</a>`).join('') : '<div id="root"></div><script>1</script>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const base = `http://127.0.0.1:${srv.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', FIRECRAWL_URL: base });
  let begun = 0; let open = 0;
  const firecrawlFetcher = (_url, { signal }) => { begun++; open++; return new Promise((_, reject) => signal.addEventListener('abort', () => { open--; reject(signal.reason); }, { once: true })); };
  let tail; const out = await runCrawl({ start_urls: [base + '/'], mode: 'crawl', concurrency: 5 }, policy, { answerBy: Date.now() + 17_000, after: p => { tail = p; }, firecrawlFetcher });
  assert.deepEqual([out.stats.pages_fetched, out.failures.map(f => f.error)], [1, Array(5).fill('not_finished')]);
  await tail; await delay(500); assert.deepEqual([begun, open], [2, 0], 'two places: three pages waited for one');
});

test('a CRAWL_MAX_SECONDS that worked without CRAWL_ANSWER_SECONDS still does', () => {
  for (const CRAWL_MAX_SECONDS of ['0', '150', '86400', '200000']) createServer({ env: { CRAWL_TOKEN: 'x'.repeat(32), CRAWL_MAX_SECONDS } });
  for (const CRAWL_ANSWER_SECONDS of ['15', '86401', 'soon']) assert.throws(() => createServer({ env: { CRAWL_TOKEN: 'x'.repeat(32), CRAWL_ANSWER_SECONDS } }), /CRAWL_ANSWER_SECONDS/);
});

test('/v1/crawl: a request that waited too long is told busy, one that got its turn answers in time, a stuck crawl ends the wait', async t => {
  const gates = []; const seen = [];
  const crawl = async (body, _policy, { answerBy, after }) => { seen.push(answerBy - Date.now()); const hold = new Promise(r => gates.push(r)); if (body.start_urls[0].endsWith('/tail')) { after(hold); return { status: 'ok' }; } await hold; return { status: 'ok' }; };
  const srv = createServer({ env: { CRAWL_TOKEN: 'x'.repeat(32), CRAWL_ANSWER_SECONDS: '18' }, crawl });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => { gates.forEach(g => g()); srv.closeAllConnections(); srv.close(); });
  const url = `http://127.0.0.1:${srv.address().port}`;
  const post = async path => { const from = Date.now(); const r = await fetch(url + '/v1/crawl', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + 'x'.repeat(32) }, body: JSON.stringify({ start_urls: ['https://example.test' + path] }) }); return [r.status, await r.json(), Date.now() - from]; };
  const health = async () => { const h = await (await fetch(url + '/healthz')).json(); return [h.running, h.queued]; };
  // Its answer goes out, but the next crawl waits until it is cleaned up.
  assert.deepEqual((await post('/tail')).slice(0, 2), [200, { status: 'ok' }]); assert.deepEqual(await health(), [1, 0]);
  const waited = post('/next'); await delay(1_000); assert.deepEqual(await health(), [1, 1]);
  gates.shift()(); await delay(100); assert.deepEqual(await health(), [1, 0]);
  assert.ok(seen[1] > 16_000 && seen[1] < 17_100, 'the time in line counts');
  const late = await post('/late');   // may wait (18 - 15) * 2 / 3 = 2 s
  assert.deepEqual(late.slice(0, 2), [429, { error: 'busy', retry_after_s: 30 }]); assert.ok(late[2] > 1_800 && late[2] < 3_000);
  assert.deepEqual(await health(), [1, 0], 'it left the line');
  const stuck = await waited; assert.deepEqual(stuck.slice(0, 2), [504, { error: 'crawl_timed_out' }]); assert.ok(stuck[2] > 17_500 && stuck[2] < 19_500);
  assert.deepEqual(await health(), [1, 0], 'a stuck crawl keeps its place until it ends');
  gates.shift()(); await delay(100); assert.deepEqual(await health(), [0, 0]);
});

test('sitemap mode reads prefixed and CDATA sitemaps, leaves image addresses alone, and counts a sitemap once however it is written', async t => {
  let files = {}; const asked = [];
  const srv = http.createServer((req, res) => {
    const base = `http://${req.headers.host}`; const body = files[req.url]; asked.push(req.url);
    if (typeof body === 'string') return res.end(body.replaceAll('BASE', base));
    if (req.url === '/robots.txt' || /\.xml$/.test(req.url)) { res.statusCode = 404; return res.end(); }
    res.setHeader('content-type', 'text/html'); res.end('<title>Page</title>');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const run = async (sitemaps, starts = ['/sitemap.xml']) => {
    files = sitemaps; asked.length = 0;
    const out = await runCrawl({ start_urls: starts.map(p => (p.startsWith('/') ? base + p : p.replace('BASE', base.slice(7)))), mode: 'sitemap', max_pages: 50 }, policy);
    return [out.records.map(r => r.url.slice(base.length)).sort(), out.limitations.filter(l => l.includes('sitemap(s)')).map(l => parseInt(l, 10))];
  };
  const image = '<image:image><image:loc>BASE/photo</image:loc></image:image>';
  assert.deepEqual(await run({ '/sitemap.xml': `<urlset><url><loc>BASE/a?x=1&amp;y=2</loc>${image}</url><url><loc> BASE/b </loc></url></urlset>` }), [['/a?x=1&y=2', '/b'], []], 'an ordinary sitemap with images');
  assert.deepEqual(await run({ '/sitemap.xml': `<sm:urlset xmlns:sm="x"><sm:url><sm:loc>BASE/a</sm:loc>${image}</sm:url></sm:urlset>` }), [['/a'], []], 'prefix');
  assert.deepEqual(await run({ '/sitemap.xml': '<urlset><url><loc><![CDATA[BASE/a?x=1&y=2]]></loc></url><url><loc>\n<![CDATA[ BASE/b?f[0]=1 ]]>\n</loc></url></urlset>' }), [['/a?x=1&y=2', '/b?f[0]=1'], []], 'CDATA');
  assert.deepEqual(await run({ '/sitemap.xml': '<s:sitemapindex><s:sitemap><s:loc><![CDATA[BASE/one.xml]]></s:loc></s:sitemap><s:sitemap><s:loc>BASE/maps?p=2</s:loc></s:sitemap></s:sitemapindex>', '/one.xml': '<urlset><loc>BASE/a</loc></urlset>', '/maps?p=2': '<urlset><loc>BASE/b</loc></urlset>' }), [['/a', '/b'], []], 'an index holds sitemaps only, whatever their names');
  assert.deepEqual(await run({ '/sitemap.xml': '<!-- listed in the <sitemapindex> at /index.xml --><urlset><loc>BASE/a</loc></urlset>' }), [['/a'], []], 'a comment that names an index');
  assert.deepEqual(await run({ '/sitemap.xml': '<!-- a <urlset> --><!-- <x:urlset> --><s:sitemapindex><s:loc>BASE/one.xml</s:loc></s:sitemapindex>', '/one.xml': '<!-- never closed <urlset><loc>BASE/a</loc></urlset>' }), [['/a'], []], 'comments that name a url set');
  for (const comment of ['<!-->', '<!--->', '<!-- x --!>', '<!-- x ', '<!-- not a <urlset> --!>']) {
    assert.deepEqual(await run({ '/sitemap.xml': `${comment}<s:sitemapindex><s:loc>BASE/one.xml</s:loc><!-- end --></s:sitemapindex>`, '/one.xml': `${comment}<s:urlset><s:loc>BASE/a</s:loc><!-- end --></s:urlset>` }), [['/a'], []], `malformed comment ${comment}`);
  }
  assert.deepEqual((await run({}, ['/gone.xml', '/gone.xml#x', 'HTTP://BASE/gone.xml']))[1], [1], 'one missing sitemap in three spellings');
  const index = `<sitemapindex>${Array.from({ length: 10 }, (_, i) => `<loc>BASE/s${i}.xml#n</loc>`).join('')}</sitemapindex>`;
  const maps = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`/s${i}.xml`, `<urlset><loc>BASE/p${i}</loc></urlset>`]));
  assert.deepEqual((await run({ '/sitemap.xml': index, ...maps }, ['/sitemap.xml', 'HTTP://BASE/s9.xml']))[1], [], 'left out of the index, read as a start URL');
});

test('reading a hostile sitemap takes time in proportion to its length', async () => {
  const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' }); const size = 4_000_000; const gap = ' '.repeat(size);
  const srv = http.createServer((req, res) => res.end()); await new Promise(r => srv.listen(0, '127.0.0.1', r)); const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    for (const part of ['<loc><![CDATA[', '<loc><![CDATA[a]]>', '<loc><![CDATA[]', '<loc>', '<loc>a</', `<loc>${gap}<x>`, `<loc><![CDATA[a]]>${gap}<x>`, `<loc>a</loc${gap}`, `<loc><![CDATA[${']'.repeat(size)}`, '<' + 'a'.repeat(size), '<a:'.repeat(1000), '<!--', '<!-- -->', `<sitemapindex><loc>${base}/m?1</loc>`, `<sitemapindex><loc>${base}/m.xml</loc>`]) {
      const from = Date.now();
      await runCrawl({ start_urls: [base + '/'], mode: 'sitemap', max_pages: 3 }, policy, { fetcher: async () => new Response('<urlset>' + part.repeat(Math.ceil(size / part.length))) });
      assert.ok(Date.now() - from < 5_000, `${part.slice(0, 20)}: ${Date.now() - from} ms`);
    }
  } finally { srv.close(); }
});
