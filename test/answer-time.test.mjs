// What the answer-time change must hold, beyond service.test.mjs and answer-reporting.test.mjs. Offline; the tests run side by
// side, because most of them wait for an answer that is due in 17 seconds (no page starts after 2 s, pages are given up at 12 s).
// On a busy machine Crawlee reads fewer pages at a time, so what is expected follows from the requests the site saw.
// CRAWL_BASELINE: a checkout of the version to compare ordinary crawls with (2.5.9). CRAWL_BROWSER_EXECUTABLE: as in browser.test.mjs.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { startFixture } from './fixture-site.mjs';
import { runCrawl, crawlPolicy } from '../src/crawl.mjs';
import { createServer } from '../src/server.mjs';
import { storeFor } from '../src/capture.mjs';

const TOKEN = 'acceptance-token-0123456789'; const words = 'words '.repeat(300);
const spa = '<div id="root"></div><script>1</script>';
const links = paths => paths.map(p => `<a href="${p}">x</a>`).join('');
const env = (extra = {}) => ({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', ...extra });
const errors = []; process.on('unhandledRejection', e => errors.push(e));

// pages: path -> (req, res, nth visit) => html, or undefined when the page answers by itself (or never). No robots.txt unless given.
async function site(t, given) {
  const pages = new Map(Object.entries(given)); const stars = [...pages].filter(([k]) => k.endsWith('*'));
  const hits = []; const n = {}; const from = Date.now(); let open = 0;
  const srv = http.createServer((req, res) => {
    hits.push({ url: req.url, at: Date.now() - from }); n[req.url] = (n[req.url] || 0) + 1; open++; res.on('close', () => { open--; });
    const page = pages.has(req.url) ? pages.get(req.url) : stars.find(([k]) => req.url.startsWith(k.slice(0, -1)))?.[1];
    if (req.url !== '/robots.txt') res.setHeader('content-type', 'text/html');
    if (page === undefined) { res.statusCode = 404; return res.end(); }
    const body = typeof page === 'function' ? page(req, res, n[req.url]) : page;
    if (body !== undefined) res.end(body);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { base: `http://127.0.0.1:${srv.address().port}`, hits, open: () => open };
}
const never = () => undefined;
const tempDir = t => { const d = mkdtempSync(join(tmpdir(), 'accept-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const answerOf = (html, url, status = 200) => Response.json({ success: true, data: { rawHtml: html, metadata: { url, statusCode: status } } });

// Runs a crawl that is due in `secs`, and checks what holds for every such crawl: on time, unchanged afterwards, cleaned up soon.
async function due(body, policy, { secs = 17, cleanMs = 4_000, ...opts } = {}) {
  const answerBy = Date.now() + secs * 1000; let tail;
  const out = await runCrawl(body, policy, { answerBy, after: p => { tail = p; }, ...opts });
  assert.ok(Date.now() < answerBy - 2_000, `answered ${answerBy - Date.now()} ms before it was due`);
  const before = structuredClone(out); const from = Date.now(); await tail;
  assert.ok(Date.now() - from < cleanMs, `cleaned up in ${Date.now() - from} ms`); await delay(300);
  assert.deepEqual(out, before, 'nothing changes after the answer');
  return out;
}
// Those of `paths` that the site was asked for: still being read at the end. Requests sent together can arrive in any order.
const unfinished = (s, paths) => paths.filter(p => s.hits.some(h => h.url === p)).map(p => [p, 'not_finished']);
const sorted = list => list.toSorted((a, b) => (a[0] < b[0] ? -1 : 1));
const failed = out => out.failures.map(f => [new URL(f.url).pathname, f.error]);
const exe = process.env.CRAWL_BROWSER_EXECUTABLE;
const haveBrowser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) }).then(b => b.close().then(() => true), () => false);

// Ordinary crawls give what the version before gave: with a due time, as a job, and as a job cut after any line and resumed.
const root = process.env.CRAWL_BASELINE; const skip = !(root && existsSync(join(root, 'src/crawl.mjs'))) && 'set CRAWL_BASELINE';
const old = skip ? null : (await import(pathToFileURL(join(root, 'src/crawl.mjs')).href)).runCrawl;
const oldStoreFor = skip ? null : (await import(pathToFileURL(join(root, 'src/capture.mjs')).href)).storeFor;
// `not_tried` is new in 2.7.0 and left out here; own-process.test.mjs covers it.
const comparable = r => {
  const { crawl_id, not_tried, stats: { seconds, not_tried: _n, ...stats }, records, refused, failures, firecrawl, ...rest } = r;
  const rec = ({ listing_url, duplicate_urls, capture_id, sha256, fetched_at, extracted_at, ...x }) => ({ ...x, captured: !!capture_id, urls: [listing_url, ...(duplicate_urls || [])].sort() });
  const sorted = a => a.map(x => JSON.stringify(x)).sort();
  return { ...rest, firecrawl: { ...firecrawl, failures: sorted(firecrawl.failures) }, stats, records: sorted(records.map(rec)), refused: sorted(refused), failures: sorted(failures) };
};
const memoryJournal = (lines = []) => { const j = { crawlId: 'j', lines: structuredClone(lines), kept: structuredClone(lines), replace: async ls => { j.kept = structuredClone(ls); }, append: async l => { j.kept.push(structuredClone(l)); } }; return j; };

describe('acceptance', () => {
describe('answers in time', { concurrency: true }, () => {
  test('A1 pages given up come first, in the order their (last) try started, also with more failures than the report shows', async t => {
    const gone = Array.from({ length: 60 }, (_, i) => `/gone/${i}`);
    const s = await site(t, { '/': links(['/slow/1', '/slow/2', ...gone, '/slow/3']) + words, '/slow/*': never });
    const out = await due({ start_urls: [s.base + '/'], mode: 'crawl', max_pages: 100, concurrency: 5 }, crawlPolicy(env()), { secs: 24 });
    const slow = unfinished(s, ['/slow/1', '/slow/2', '/slow/3']); const read = s.hits.filter(h => h.url.startsWith('/gone/')).length;
    assert.ok(slow.length > 0); assert.equal(out.stats.failures, slow.length + read); assert.equal(out.failures.length, Math.min(50, slow.length + read));
    assert.deepEqual(sorted(failed(out).slice(0, slow.length)), slow); assert.ok(failed(out).slice(slow.length).every(f => f[1] === 'http_404'));
    assert.deepEqual([out.stats.pages_fetched, out.records.length, out.status, out.stats.stopped], [1, 1, 'partial', 'time_budget']);
  });

  test('A2 a page on its second try is listed once, by the start of that try', async t => {
    const s = await site(t, { '/': links(['/flaky', '/slow/1', '/slow/2']) + words, '/slow/*': never, '/flaky': (_q, res, n) => { if (n > 1) return undefined; setTimeout(() => { res.statusCode = 500; res.end('x'); }, 500); return undefined; } });
    const out = await due({ start_urls: [s.base + '/'], mode: 'crawl', concurrency: 5 }, crawlPolicy(env()), { secs: 24 });
    const tried = s.hits.filter(h => h.url === '/flaky').length; assert.ok(tried <= 2);
    const slow = unfinished(s, ['/slow/1', '/slow/2']);
    assert.deepEqual([sorted(failed(out).slice(0, slow.length)), failed(out).slice(slow.length)], [slow, tried === 2 ? [['/flaky', 'not_finished']] : []]);
  });

  test('A3 a robots.txt that never answers: its page is given up, the others are returned', async t => {
    const mute = await site(t, { '/robots.txt': never, '/x': 'x' }); const s = await site(t, { '/a': `<title>A</title>${words}` });
    const out = await due({ start_urls: [mute.base + '/x', s.base + '/a'], mode: 'page' }, crawlPolicy(env()));
    assert.deepEqual([failed(out), out.records.map(r => r.url), out.refused], [[['/x', 'not_finished']], [s.base + '/a'], []]);
    assert.ok(!mute.hits.some(h => h.url === '/x'));
  });

  for (const [when, ms] of [['before', 5_000], ['after', 13_000]]) test(`A4 a page refused by robots.txt ${when} the pages are given up does not start another`, async t => {
    const s = await site(t, { '/': links(['/a', '/b', '/c']) + words, '/a': 'a', '/b': 'b', '/c': 'c' });
    const other = await site(t, { '/robots.txt': (_q, res) => { setTimeout(() => res.end('User-agent: *\nDisallow: /'), ms); }, '/private': 'p' });
    const out = await due({ start_urls: [s.base + '/', other.base + '/private'], mode: 'crawl', max_pages: 2 }, crawlPolicy(env()));
    await delay(2_000);
    assert.deepEqual(s.hits.filter(h => h.url !== '/robots.txt').map(h => h.url), ['/']); assert.ok(!other.hits.some(h => h.url === '/private'));
    assert.deepEqual([out.records.length, out.stats.pages_fetched, out.stats.stopped], [1, 1, 'time_budget']);
    assert.deepEqual([failed(out), out.refused.map(r => r.reason)], when === 'before' ? [[], ['skipped_robotsTxt']] : [[['/private', 'not_finished']], []]);
  });

  test('A4b room given by a refused page is still used in time', async t => {
    const s = await site(t, { '/': links(['/a', '/b', '/c']) + words, '/a': 'a', '/b': 'b', '/c': 'c' });
    const other = await site(t, { '/robots.txt': (_q, res) => { setTimeout(() => res.end('User-agent: *\nDisallow: /'), 500); }, '/private': 'p' });
    const out = await due({ start_urls: [s.base + '/', other.base + '/private'], mode: 'crawl', max_pages: 2 }, crawlPolicy(env()), { secs: 30 });
    assert.deepEqual([out.records.length, out.stats.pages_fetched, out.stats.stopped, out.failures], [2, 2, 'max_pages', []]);
  });

  for (const capture of [false, true]) test(`A5 downloads that never end are given up (capture ${capture})`, async t => {
    const half = (_q, res) => { res.write(`<title>Half</title>${words}`); const i = setInterval(() => res.write(words), 200); res.on('close', () => clearInterval(i)); };
    const s = await site(t, { '/ok': `<title>OK</title>${words}`, '/drip': half, '/stall': (_q, res) => { res.write('<title>'); } });
    const out = await due({ start_urls: ['/drip', '/ok', '/stall'].map(p => s.base + p), mode: 'page', capture }, crawlPolicy(env({ CRAWL_CAPTURE_DIR: tempDir(t) })));
    assert.deepEqual([sorted(failed(out)), out.records.length], [[['/drip', 'not_finished'], ['/stall', 'not_finished']], 1]);
    if (capture) assert.deepEqual([out.capture.stored, out.capture.not_stored], [1, 0]);
  });

  for (const status of [403, 404]) test(`A6 a page recovered through Firecrawl (${status}) counts once although its capture is slow`, async t => {
    const s = await site(t, { '/p': (_q, res) => { res.statusCode = status; return spa; } });
    const policy = crawlPolicy(env({ FIRECRAWL_URL: s.base, CRAWL_CAPTURE_DIR: tempDir(t) }));
    t.mock.method(storeFor(policy.capture), 'write', async () => { await delay(13_500); return { ok: true, meta: { capture_id: 'late' } }; });
    const out = await due({ start_urls: [s.base + '/p'], mode: 'page', capture: true }, policy, { firecrawlFetcher: async (_u, { body }) => answerOf(`<title>R</title>${words}`, JSON.parse(body).url) });
    assert.deepEqual([out.failures, out.records.length, out.stats.pages_fetched, out.firecrawl.http_failures_recovered, out.firecrawl.pages_rendered, out.capture.not_stored], [[], 1, 1, 1, 1, 1]);
    assert.equal(out.records[0].capture_id, undefined);
  });

  test('A7 the time is up during a recovery: given up, no other failure, no crash', async t => {
    const s = await site(t, { '/blocked': (_q, res) => { res.statusCode = 403; return 'no'; }, '/ok': `<title>OK</title>${words}` });
    let asked = 0;
    const firecrawlFetcher = (_u, { signal }) => { asked++; return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })); };
    const out = await due({ start_urls: [s.base + '/blocked', s.base + '/ok'], mode: 'page' }, crawlPolicy(env({ FIRECRAWL_URL: s.base })), { firecrawlFetcher });
    assert.equal(asked, 1);
    assert.deepEqual([failed(out), out.records.length, out.stats.pages_fetched, out.firecrawl.failures, out.firecrawl.http_failures_recovered], [[['/blocked', 'not_finished']], 1, 1, [], 0]);
  });

  test('A8 browser mode: pages that never finish are given up, the rest is returned, the browser is closed', { skip: !haveBrowser && 'no Chromium' }, async t => {
    const s = await site(t, { '/ok': '<title>OK</title><p id="x"></p><script>x.textContent="made by script"</script>', '/image': '<title>I</title><img src="/never.png">', '/never.png': never, '/loop': '<title>L</title><script>addEventListener("load",()=>setTimeout(()=>{for(;;);},50))</script>' });
    const policy = crawlPolicy(env({ CRAWL_BROWSER: 'true', CRAWL_BROWSER_SETTLE_MS: '500', CRAWL_BROWSER_MAX_CONCURRENCY: '3', ...(exe ? { CRAWL_BROWSER_EXECUTABLE: exe } : {}) }));
    const out = await due({ start_urls: ['/ok', '/image', '/loop'].map(p => s.base + p), mode: 'page', render: 'browser', concurrency: 3 }, policy, { secs: 25, cleanMs: 8_000 });
    assert.deepEqual([sorted(failed(out)), out.records.map(r => r.url)], [unfinished(s, ['/image', '/loop']), [s.base + '/ok']]);
    assert.deepEqual([out.stats.pages_fetched, out.browser.pages_rendered, out.browser.pages_refused], [1, 1, 0]);
    assert.equal(s.open(), 0);
  });

  test('A8b browser mode: a page given up after it was rendered takes its counts back', { skip: !haveBrowser && 'no Chromium' }, async t => {
    const mute = await site(t, { '/robots.txt': never }); const s = await site(t, { '/': `<title>H</title><a href="${mute.base}/z">z</a>${words}` });
    const policy = crawlPolicy(env({ CRAWL_BROWSER: 'true', CRAWL_BROWSER_SETTLE_MS: '0', ...(exe ? { CRAWL_BROWSER_EXECUTABLE: exe } : {}) }));
    const out = await due({ start_urls: [s.base + '/'], mode: 'crawl', render: 'browser' }, policy, { secs: 25, cleanMs: 8_000 });
    assert.ok(mute.hits.length > 0); assert.deepEqual([failed(out), out.records.length, out.stats.pages_fetched, out.browser.pages_rendered, out.status], [[['/', 'not_finished']], 0, 0, 0, 'failed']);
  });

  test('A9 the real server: a request in line behind a slow crawl answers in time too, one that waited too long is busy', async t => {
    const s = await site(t, { '/slow/*': never, '/a': `<title>A</title>${words}` });
    const srv = createServer({ env: env({ CRAWL_TOKEN: TOKEN, CRAWL_ANSWER_SECONDS: '24' }) });
    await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => { srv.closeAllConnections(); srv.close(); });
    const url = `http://127.0.0.1:${srv.address().port}`;
    const post = async paths => { const from = Date.now(); const r = await fetch(url + '/v1/crawl', { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN }, body: JSON.stringify({ start_urls: paths.map(p => s.base + p), mode: 'page' }) }); return { status: r.status, out: await r.json(), secs: (Date.now() - from) / 1000 }; };
    const first = post(['/a', '/slow/1']); await delay(1_000); const early = post(['/a']); await delay(13_500); const behind = post(['/a', '/slow/2']);
    const e = await early; assert.deepEqual([e.status, e.out], [429, { error: 'busy', retry_after_s: 30 }]); assert.ok(e.secs > 5.5 && e.secs < 7.5, `${e.secs} s`);
    for (const r of [await first, await behind]) {
      assert.ok(r.secs < 22, `${r.secs} s`); assert.deepEqual([r.status, r.out.records.length, failed(r.out).map(f => f[1]), r.out.stats.stopped], [200, 1, ['not_finished'], 'time_budget']);
    }
    await delay(1_000); const h = await (await fetch(url + '/healthz')).json(); assert.deepEqual([h.running, h.queued, h.served], [0, 0, 2]);
  });

  test('A10 a job is not cut short by the answer time', async t => {
    const s = await site(t, { '/slow': (_q, res) => { setTimeout(() => res.end('<title>Slow</title>'), 13_000); } });
    const srv = createServer({ env: env({ CRAWL_TOKEN: TOKEN, CRAWL_ANSWER_SECONDS: '16', CRAWL_JOBS_DIR: tempDir(t) }) });
    await new Promise(r => srv.listen(0, '127.0.0.1', r)); t.after(() => { srv.closeAllConnections(); srv.close(); });
    const url = `http://127.0.0.1:${srv.address().port}`; const headers = { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN };
    const { job_id } = await (await fetch(url + '/v1/jobs', { method: 'POST', headers, body: JSON.stringify({ start_urls: [s.base + '/slow'], mode: 'page' }) })).json();
    let job; for (let i = 0; i < 100; i++) { job = await (await fetch(`${url}/v1/jobs/${job_id}`, { headers })).json(); if (job.result || job.error) break; await delay(200); }
    assert.deepEqual([job.status, job.result?.status, job.result?.records.length, job.result?.failures], ['finished', 'ok', 1, []]);
  });
});

describe('same as the version before', { concurrency: true, skip }, () => {
  const deep = '<div>'.repeat(20_000);
  const fcPages = { '/js': `<title>JS</title>${links(['/late', '/x'])}${words}`, '/blocked': `<title>B</title>${links(['/y'])}${words}`, '/gone': `<title>G</title>${words}`, '/deep': deep };
  const fcFetch = async (url, { body }) => {
    if (url.endsWith('/v2/map')) { const b = JSON.parse(body).url.replace(/\/$/, ''); return Response.json({ success: true, links: ['/x', '/y', '/js', '/x'].map(p => b + p) }); }
    const u = JSON.parse(body).url; const html = fcPages[new URL(u).pathname]; if (!html) return new Response('', { status: 500 });
    return answerOf(html, u);
  };
  const no = (_q, res) => { res.statusCode = 403; return 'no'; };
  const mixed = { '/robots.txt': 'User-agent: *\nDisallow: /private', '/sitemap.xml': (q, res) => { res.setHeader('content-type', 'application/xml'); return `<urlset>${['/x', '/y', '/missing', '/private/1', '/js'].map(p => `<url><loc>http://${q.headers.host}${p}</loc></url>`).join('')}</urlset>`; },
    '/': `<title>H</title>${links(['/x', '/y', '/js', '/blocked', '/gone', '/missing', '/private/1', '/json', '/flaky', '/off', '/deep', '/broken'])}${words}`, '/x': `<title>X</title>${links(['/', '/y', '/z'])}${words}`, '/y': `<title>Y</title>${links(['/z'])}${words}`, '/z': `<title>Z</title>${words}`, '/late': `<title>L</title>${words}`,
    '/js': spa, '/blocked': no, '/deep': no, '/broken': no, '/gone': (_q, res) => { res.statusCode = 410; return spa; }, '/json': (_q, res) => { res.setHeader('content-type', 'application/json'); return '{}'; },
    '/flaky': (_q, res, n) => { if (n % 2) { res.statusCode = 503; return 'x'; } return `<title>F</title>${words}`; }, '/off': (q, res) => { res.statusCode = 302; res.setHeader('location', `http://localhost:${q.socket.localPort}/`); return ''; } };
  const cases = [
    ['crawl, no Firecrawl', { mode: 'crawl', max_pages: 40 }, {}],
    ['crawl with Firecrawl', { mode: 'crawl', max_pages: 40 }, { fc: true }],
    ['crawl with Firecrawl and captures', { mode: 'crawl', max_pages: 40, capture: true }, { fc: true, cap: true }],
    ['page limit', { mode: 'crawl', max_pages: 4, concurrency: 1 }, {}],
    ['depth 1, index pages left out', { mode: 'crawl', max_depth: 1, include_patterns: ['**/x', '**/blocked', '**/gone'] }, { fc: true }],
    ['recovered index page', { start: ['/blocked', '/gone'], mode: 'crawl', include_patterns: ['**/y'] }, { fc: true }],
    ['sitemap', { mode: 'sitemap' }, { fc: true }], ['map', { mode: 'map' }, { fc: true, noJournal: false }],
    ['page', { mode: 'page', start: ['/x', '/js', '/missing', '/x'] }, { fc: true }],
  ];
  for (const [name, { start = ['/'], ...body }, { fc, cap }] of cases) test(`B1 ${name}`, async t => {
    // /flaky fails every other visit, so each crawl sees it fail once.
    // With <body>: before 2.7.0 a page without it had no text, see own-process.test.mjs.
    const withBody = Object.fromEntries(Object.entries(mixed).map(([k, v]) => [k, (...a) => { const b = typeof v === 'function' ? v(...a) : v; return k === '/robots.txt' || !/<(title|p|div|a)\b/.test(b) ? b : '<body>' + b; }]));
    const s = await site(t, withBody); const policy = crawlPolicy(env({ ...(fc ? { FIRECRAWL_URL: s.base } : {}), ...(cap ? { CRAWL_CAPTURE_DIR: tempDir(t) } : {}) }));
    const req = { concurrency: 2, ...body, start_urls: start.map(p => s.base + p) }; const opts = { firecrawlFetcher: fcFetch };
    const want = comparable(await old(req, policy, opts)); assert.ok(want.stats.pages_fetched > 0);
    assert.deepEqual(comparable(await runCrawl(req, policy, { ...opts, answerBy: Date.now() + 165_000 })), want, 'with a due time');
    const jOld = memoryJournal(); const jNew = memoryJournal();
    assert.deepEqual(comparable(await old(req, policy, { ...opts, journal: jOld })), want); assert.deepEqual(comparable(await runCrawl(req, policy, { ...opts, journal: jNew })), want, 'as a job');
    if (cap) return;
    // Cut in the middle: a job of this version, and one that the version before started (an upgrade with a job running).
    for (const [from, j] of [['own', jNew], ['2.5.9', jOld]]) for (const cut of new Set([1, Math.ceil(j.kept.length / 2), j.kept.length - 1])) {
      if (cut < 1) continue; const lines = j.kept.slice(0, cut);
      const then = comparable(await old(req, policy, { ...opts, journal: memoryJournal(lines) }));
      assert.deepEqual(comparable(await runCrawl(req, policy, { ...opts, journal: memoryJournal(lines) })), then, `${from} journal cut after line ${cut}`);
    }
  });
  test('B2 vehicles with duplicates, robots.txt and paging', async t => {
    const f = await startFixture({ n: 20, perPage: 10 }); t.after(() => { f.server.closeAllConnections(); f.server.close(); }); const policy = crawlPolicy(env());
    const req = { start_urls: [f.base + '/inventory'], mode: 'crawl', profile: 'vehicle', include_patterns: [f.base + '/inventory/*'], max_pages: 40, max_depth: 3 };
    const want = comparable(await old(req, policy)); assert.equal(want.stats.duplicates, 1);
    assert.deepEqual(comparable(await runCrawl(req, policy, { answerBy: Date.now() + 165_000 })), want);
    const j = memoryJournal(); assert.deepEqual(comparable(await runCrawl(req, policy, { journal: j })), want);
    for (const cut of [1, 5, 12, 20]) assert.deepEqual(comparable(await runCrawl(req, policy, { journal: memoryJournal(j.kept.slice(0, cut)) })), want, `cut ${cut}`);
  });
  test('B3 a slow capture that costs a recovered page its first try: the same counts', async t => {
    const s = await site(t, { '/gone': mixed['/gone'] }); const count = async (run, storeFor) => {
      const policy = { ...crawlPolicy(env({ FIRECRAWL_URL: s.base, FIRECRAWL_TIMEOUT_MS: '5000', CRAWL_CAPTURE_DIR: tempDir(t) })), handlerSecs: 1 }; const store = storeFor(policy.capture); const write = store.write.bind(store); let n = 0;
      store.write = async (...a) => { if (n++ === 0) await delay(7_000); return write(...a); };
      const out = await run({ start_urls: [s.base + '/gone'], mode: 'page', capture: true }, policy, { firecrawlFetcher: fcFetch });
      assert.deepEqual([n, out.firecrawl.http_failures_recovered, out.stats.pages_fetched], [2, 1, 1]); return comparable(out);
    };
    const [a, b] = [await count(old, oldStoreFor), await count(runCrawl, storeFor)]; assert.deepEqual(b, a);
  });
  test('B4 browser mode', { skip: !haveBrowser && 'no Chromium' }, async t => {
    const f = await startFixture({ duplicate: false }); t.after(() => { f.server.closeAllConnections(); f.server.close(); });
    const policy = crawlPolicy(env({ CRAWL_BROWSER: 'true', CRAWL_BROWSER_SETTLE_MS: '300', ...(exe ? { CRAWL_BROWSER_EXECUTABLE: exe } : {}) }));
    const req = { start_urls: ['/js/list', '/js/img-private', '/js/redirect-private', '/js/ws', '/js/json', '/missing'].map(p => f.base + p), mode: 'crawl', render: 'browser', device: 'mobile', max_depth: 1 };
    assert.deepEqual(comparable(await runCrawl(req, policy, { answerBy: Date.now() + 165_000 })), comparable(await old(req, policy)));
  });
});
});

test('no promise was rejected without a handler', () => assert.deepEqual(errors.map(String), []));
