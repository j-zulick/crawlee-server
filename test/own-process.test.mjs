// What holds for every crawl the server runs (docs/ARCHITECTURE.md, "One process per crawl"). Offline. The numbers are those of
// the definition of done. Limits are wide, so that a busy machine passes too.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createServer } from '../src/server.mjs';
import { isolated, isolationPolicy } from '../src/isolate.mjs';
import { runCrawl, crawlPolicy } from '../src/crawl.mjs';

const TOKEN = 'own-process-token-0123456789'; const words = 'word '.repeat(300); const ok = `<html><head><title>ok</title></head><body><p>${words}</p></body></html>`;
// Keeps the reader of itemprop fields busy for minutes, without the deep nesting that would end in a stack overflow instead.
const STALLS = '<html><head><title>t</title></head><body>' + '<div itemscope>'.repeat(1200) + '<i itemprop=b>x</i>'.repeat(20_000);
const auth = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
const exe = process.env.CRAWL_BROWSER_EXECUTABLE;
const haveBrowser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) }).then(b => b.close().then(() => true), () => false);
if (process.env.CRAWL_BROWSER_REQUIRED === '1') assert.ok(haveBrowser, 'Chromium is required here');

// pages: path -> HTML, or (req, res) => HTML or undefined when it answers by itself or never.
async function site(t, pages) {
  const given = new Map(Object.entries(pages)); const hits = []; const srv = http.createServer((q, r) => {
    hits.push(q.url); const p = given.get(q.url); if (p === undefined) { r.statusCode = 404; return r.end(); }
    r.setHeader('content-type', 'text/html'); const b = typeof p === 'function' ? p(q, r) : p; if (b !== undefined) r.end(b);
  }).listen(0, '127.0.0.1');
  await once(srv, 'listening'); t.after(() => { srv.closeAllConnections(); srv.close(); });
  return { base: `http://127.0.0.1:${srv.address().port}`, hits };
}
const envOf = extra => ({ CRAWL_TOKEN: TOKEN, CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_STALL_SECONDS: '8', ...extra });
async function api(t, extra) {
  const srv = createServer({ env: envOf(extra) }).listen(0, '127.0.0.1'); await once(srv, 'listening'); t.after(() => { srv.closeAllConnections(); srv.close(); });
  const url = `http://127.0.0.1:${srv.address().port}`;
  return { srv, url, health: async () => (await fetch(url + '/healthz')).json(), crawl: async (body, signal) => { const r = await fetch(url + '/v1/crawl', { method: 'POST', headers: auth, body: JSON.stringify(body), signal }); const out = { code: r.status, ...(await r.json()) }; assert.ok(r.status !== 200 || !('error' in out), 'callers take a top-level error as a crawl without records'); return out; } };
}
const paths = (list, key = 'url') => list.map(x => new URL(x[key]).pathname).sort();
const never = () => undefined;
const until = async (check, what, ms = 20_000) => { for (const end = Date.now() + ms; !(await check());) { assert.ok(Date.now() < end, what); await delay(50); } };

describe('one process per crawl', { concurrency: 3 }, () => {
  test('a page that hangs the crawl delays nobody else, and only that page is lost', async t => {
    const s = await site(t, { '/1': ok, '/2': ok, '/3': ok, '/bad': STALLS }); const a = await api(t);
    let worst = 0; let on = true; const poll = (async () => { while (on) { const from = Date.now(); await a.health(); worst = Math.max(worst, Date.now() - from); await delay(50); } })();
    const out = await a.crawl({ mode: 'page', start_urls: ['/1', '/bad', '/2', '/3'].map(p => s.base + p) }); on = false; await poll;
    assert.deepEqual([out.code, out.status, paths(out.records), out.failures], [200, 'partial', ['/1', '/2', '/3'], [{ url: s.base + '/bad', error: 'page_stalled' }]]);
    assert.ok(worst < 1000, `/healthz took ${worst} ms`);
  });

  // domutils 3 gave up on such a page at once. With 4 it is read, which may take longer than the crawl waits for one page.
  test('a page of nested itemscope and itemprop pairs costs at most itself', async t => {
    const s = await site(t, { '/1': ok, '/2': ok, '/3': ok, '/bad': '<html><body>' + '<div itemscope itemprop=a><i itemprop=b>x</i>'.repeat(1200) }); const a = await api(t);
    const out = await a.crawl({ mode: 'page', start_urls: ['/1', '/bad', '/2', '/3'].map(p => s.base + p) });
    assert.deepEqual([out.code, paths(out.records).filter(p => p !== '/bad'), out.not_tried], [200, ['/1', '/2', '/3'], []]);
    assert.ok(paths(out.records).includes('/bad') || out.failures.length === 1 && out.failures[0].url === s.base + '/bad', JSON.stringify(out.failures));
  });

  test('links behind a page that hangs are still followed', async t => {
    const s = await site(t, { '/': ok + '<a href=/bad>x</a><a href=/a>x</a>', '/a': ok + '<a href=/b>x</a>', '/b': ok, '/bad': STALLS });
    const out = await (await api(t)).crawl({ start_urls: [s.base + '/'], concurrency: 1 });
    assert.deepEqual([out.status, paths(out.records), paths(out.failures)], ['partial', ['/', '/a', '/b'], ['/bad']]);
  });

  test('a hanging page and an answer that is due: the pages read are returned in time', async t => {
    const s = await site(t, { '/1': ok, '/bad': (_q, r) => { setTimeout(() => r.end(STALLS), 3000); } }); const a = await api(t, { CRAWL_STALL_SECONDS: '60' });
    const from = Date.now(); const out = await a.crawl({ mode: 'page', answer_seconds: 20, start_urls: [s.base + '/1', s.base + '/bad'] });
    assert.ok(Date.now() - from < 20_000, `${Date.now() - from} ms`);
    assert.deepEqual([out.status, paths(out.records), out.failures, out.stats.stopped], ['partial', ['/1'], [{ url: s.base + '/bad', error: 'not_finished' }], 'time_budget']);
  });

  test('a small packed page of a gigabyte does not fill the memory', async t => {
    const gz = zlib.createGzip(); const parts = []; gz.on('data', c => parts.push(c)); const block = Buffer.alloc(10_000_000, 'a ');
    for (let i = 0; i < 100; i++) if (!gz.write(block)) await once(gz, 'drain'); gz.end(); await once(gz, 'end'); const bomb = Buffer.concat(parts); assert.ok(bomb.length < 2_000_000);
    const s = await site(t, { '/1': ok, '/bomb': (_q, r) => { r.setHeader('content-encoding', 'gzip'); r.end(bomb); }, '/2': ok }); const a = await api(t, { CRAWL_MEMORY_MB: '1200' });
    const out = await a.crawl({ mode: 'page', start_urls: ['/1', '/bomb', '/2'].map(p => s.base + p) });
    assert.deepEqual([paths(out.records), paths(out.failures)], [['/1', '/2'], ['/bomb']]);
    assert.equal((await a.crawl({ mode: 'page', start_urls: [s.base + '/1'] })).status, 'ok');
  });

  test('a crawl over its memory limit is stopped, and the next one runs', async t => {
    const s = await site(t, { '/1': ok }); const a = await api(t, { CRAWL_MEMORY_MB: '30' });
    const out = await a.crawl({ mode: 'page', start_urls: [s.base + '/1'] });
    assert.deepEqual([out.code, out.status, out.stats.stopped, out.not_tried], [200, 'failed', 'memory', [{ url: s.base + '/1', reason: 'memory' }]]);
    await until(async () => (await a.health()).running === 0, 'the place is free again');
  });

  test('a caller that leaves gives up its crawl and its place', async t => {
    const s = await site(t, { '/1': ok, ...Object.fromEntries([1, 2, 3, 4, 5].map(i => ['/hang' + i, never])) }); const a = await api(t);
    const gone = new AbortController(); const first = a.crawl({ mode: 'page', concurrency: 1, start_urls: [1, 2, 3, 4, 5].map(i => s.base + '/hang' + i) }, gone.signal).catch(e => e.name);
    await until(() => s.hits.includes('/hang1'), 'the crawl has begun');
    const second = a.crawl({ mode: 'page', start_urls: [s.base + '/1'] }); await until(async () => (await a.health()).queued === 1, 'the second is in line');
    const from = Date.now(); gone.abort(); await until(async () => (await a.health()).queued === 0, 'the second has the place'); assert.ok(Date.now() - from < 2000, `${Date.now() - from} ms`);
    assert.equal(await first, 'AbortError'); assert.equal((await second).status, 'ok');
    assert.ok(!s.hits.includes('/hang2'), 'nothing more is asked for');
  });

  test('a caller that leaves the line does not get a crawl', async t => {
    const s = await site(t, { '/1': ok, '/slow': (_q, r) => { setTimeout(() => r.end(ok), 3000); } }); const a = await api(t); const gone = new AbortController();
    const first = a.crawl({ mode: 'page', start_urls: [s.base + '/slow'] }); await until(() => s.hits.includes('/slow'), 'the crawl has begun');
    const second = a.crawl({ mode: 'page', start_urls: [s.base + '/1'] }, gone.signal).catch(() => 'left'); await until(async () => (await a.health()).queued === 1, 'in line');
    gone.abort(); await until(async () => (await a.health()).queued === 0, 'out of the line'); await second;
    assert.equal((await first).status, 'ok'); await delay(300); assert.ok(!s.hits.includes('/1'));
  });

  test('a server that is stopped answers with the pages it has, and a job goes on after the restart', async t => {
    const s = await site(t, { '/1': ok, '/hang': never }); const dir = mkdtempSync(join(tmpdir(), 'stop-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
    const start = async port => {
      const child = spawn(process.execPath, [fileURLToPath(new URL('../src/server.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'inherit'], env: { ...process.env, ...envOf({ CRAWL_JOBS_DIR: dir }), CRAWL_PORT: String(port) } });
      t.after(() => child.kill('SIGKILL')); await once(child.stdout, 'data'); return child;
    };
    const free = http.createServer().listen(0, '127.0.0.1'); await once(free, 'listening'); const { port } = free.address(); free.close(); const url = `http://127.0.0.1:${port}`;
    const post = async (path, body) => { const r = await fetch(url + path, { method: 'POST', headers: auth, body: JSON.stringify(body) }); const out = { code: r.status, ...(await r.json()) }; assert.ok(r.status !== 200 || !('error' in out)); return out; };
    const body = { mode: 'page', concurrency: 1, start_urls: [s.base + '/1', s.base + '/hang'] };
    let child = await start(port); const crawl = post('/v1/crawl', body); await until(() => s.hits.includes('/hang'), 'the crawl has begun');
    const waiting = post('/v1/crawl', body); const job = await post('/v1/jobs', { mode: 'page', start_urls: [s.base + '/1'] }); assert.equal(job.code, 202);
    await until(async () => (await (await fetch(url + '/healthz')).json()).queued === 2, 'both are in line');
    child.kill('SIGTERM'); const [out, late, [code]] = await Promise.all([crawl, waiting, once(child, 'exit')]);
    assert.deepEqual([out.code, out.status, paths(out.records), paths(out.failures), out.stats.stopped], [200, 'partial', ['/1'], ['/hang'], 'server_stopping']);
    assert.deepEqual([late.code, late.error, code], [503, 'server_stopping', 0]);
    child = await start(port); let view; await until(async () => { view = await (await fetch(`${url}/v1/jobs/${job.job_id}`, { headers: auth })).json(); return view.status === 'finished'; }, 'the job is done');
    assert.deepEqual(paths(view.result.records), ['/1']);
  });

  test('a job that is stopped with the server while it runs has no result, and goes on', async t => {
    const s = await site(t, { '/1': ok, '/slow': (_q, r) => { if (s.hits.filter(h => h === '/slow').length > 1) r.end(ok); } });
    const dir = mkdtempSync(join(tmpdir(), 'stop-')); t.after(() => rmSync(dir, { recursive: true, force: true }));
    const a = await api(t, { CRAWL_JOBS_DIR: dir }); const { job_id } = await (await fetch(a.url + '/v1/jobs', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'page', concurrency: 1, start_urls: [s.base + '/1', s.base + '/slow'] }) })).json();
    await until(() => s.hits.includes('/slow'), 'the second page is being read'); await a.srv.stop();
    assert.ok(!readdirSync(dir).some(f => f.endsWith('.result.json')));
    const b = await api(t, { CRAWL_JOBS_DIR: dir }); let view; await until(async () => { view = await (await fetch(`${b.url}/v1/jobs/${job_id}`, { headers: auth })).json(); return view.status === 'finished'; }, 'the job is done', 40_000);
    assert.deepEqual([paths(view.result.records), view.restarts, s.hits.filter(h => h === '/1').length], [['/1', '/slow'], 1, 1]);
  });

  test('a browser page that never stops working ends with its crawl, and no browser stays', { skip: !haveBrowser && 'Chromium is not installed' }, async t => {
    const s = await site(t, { '/loop': ok + '<script>setTimeout(()=>{for(;;);},300)</script>', '/1': ok });
    const a = await api(t, { CRAWL_BROWSER: 'true', ...(exe ? { CRAWL_BROWSER_EXECUTABLE: exe } : {}) });
    // Chromium keeps its profile in the crawl's own directory for temporary files.
    const browsers = () => readdirSync('/proc').some(p => { try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').some(a => /^--user-data-dir=.*crawl-/.test(a)); } catch { return false; } });
    let seen = false; const look = setInterval(() => { seen ||= browsers(); }, 200); t.after(() => clearInterval(look));
    const from = Date.now(); const out = await a.crawl({ mode: 'page', render: 'browser', concurrency: 1, answer_seconds: 25, start_urls: [s.base + '/1', s.base + '/loop'] }); assert.ok(Date.now() - from < 25_000);
    assert.deepEqual([paths(out.records), paths(out.failures)], [['/1'], ['/loop']]);
    await until(async () => (await a.health()).running === 0, 'the place is free');
    if (process.platform === 'linux') { assert.ok(seen, 'the browser was running'); await until(() => !browsers(), 'the browser is gone', 15_000); }
  });

  test('a site of many huge pages does not fill the server: the crawl ends with the pages that fit', async t => {
    const title = '\u4e2d'.repeat(900_000); const all = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [`/p${i}`, `<html><head><title>${title}</title></head><body>x</body></html>`]));
    const s = await site(t, { '/': ok + Object.keys(all).map(p => `<a href="${p}">x</a>`).join(''), ...all }); const a = await api(t);
    let worst = 0; let on = true; const poll = (async () => { while (on) { const from = Date.now(); await a.health(); worst = Math.max(worst, Date.now() - from); await delay(50); } })();
    const out = await a.crawl({ start_urls: [s.base + '/'], max_pages: 100 }); on = false; await poll;
    assert.deepEqual([out.code, out.status, out.stats.stopped], [200, 'partial', 'report_full']); assert.ok(out.records.length > 5 && JSON.stringify(out).length < 45_000_000);
    assert.equal(new Set([...paths(out.records), ...paths(out.failures), ...paths(out.not_tried)]).size, 1 + 80 - Math.max(0, out.stats.not_tried - 50)); assert.ok(worst < 1000, `/healthz took ${worst} ms`);
  });

  test('several pages that hang the crawl cost one stop each once they are read one at a time', async t => {
    const good = Array.from({ length: 5 }, (_, i) => '/ok' + i); const s = await site(t, { '/b1': STALLS, '/b2': STALLS, '/b3': STALLS, ...Object.fromEntries(good.map(p => [p, ok])) }); const a = await api(t, { CRAWL_STALL_SECONDS: '6' });
    const out = await a.crawl({ mode: 'page', concurrency: 3, start_urls: ['/b1', '/b2', '/b3', ...good].map(p => s.base + p) });
    assert.deepEqual([paths(out.records), out.failures.map(f => f.error), out.not_tried], [good, Array(3).fill('page_stalled'), []]); assert.ok(s.hits.filter(h => h.startsWith('/b')).length <= 6, String(s.hits));
  });

  test('pages that fill the memory among good ones: only they are lost', async t => {
    const big = '<html><body>' + '<br>'.repeat(5_000_000); const good = Array.from({ length: 5 }, (_, i) => '/ok' + i); const bad = ['/b0', '/b1', '/b2', '/b3', '/b4'];
    const s = await site(t, Object.fromEntries([...good.map(p => [p, ok]), ...bad.map(p => [p, big])])); const a = await api(t, { CRAWL_MEMORY_MB: '400', CRAWL_STALL_SECONDS: '15' });
    const out = await a.crawl({ mode: 'page', concurrency: 1, start_urls: good.flatMap((p, i) => [p, bad[i]]).map(p => s.base + p) });
    assert.deepEqual([paths(out.records), paths(out.failures), out.not_tried], [good, bad, []]);
  });

  test('what callers and the check after a deploy read: fetched_via, text and the outcome of a failed render', async t => {
    const spa = '<html><body><div id="root"></div><script>1</script></body></html>'; const s = await site(t, { '/js': spa, '/bad': spa });
    const fc = http.createServer((q, r) => { let b = ''; q.on('data', c => { b += c; }).on('end', () => { const { url } = JSON.parse(b); if (url.endsWith('/bad')) { r.statusCode = 500; return r.end(); } r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ success: true, data: { rawHtml: ok, metadata: { url, statusCode: 200 } } })); }); }).listen(0, '127.0.0.1');
    await once(fc, 'listening'); t.after(() => { fc.closeAllConnections(); fc.close(); });
    const a = await api(t, { FIRECRAWL_URL: `http://127.0.0.1:${fc.address().port}` });
    assert.deepEqual((await a.health()).firecrawl_renders, { last_success: null, last_failure: null, last_failure_outcome: null });
    const out = await a.crawl({ mode: 'page', start_urls: [s.base + '/js', s.base + '/bad'] });
    const js = out.records.find(r => r.url.endsWith('/js')); assert.deepEqual([js.fetched_via, js.text.startsWith('word word'), out.firecrawl.failures], ['firecrawl', true, [{ url: s.base + '/bad', outcome: 'http_500' }]]);
    const { last_success, last_failure, last_failure_outcome } = (await a.health()).firecrawl_renders; assert.ok(Date.parse(last_success) && Date.parse(last_failure)); assert.equal(last_failure_outcome, 'http_500');
    assert.ok(!('firecrawl_renders' in await (await api(t)).health()));
  });

  test('errors keep their meaning, and answer_seconds is checked', async t => {
    const a = await api(t);
    assert.deepEqual(await a.crawl({ start_urls: [] }), { code: 400, error: 'start_urls_1_to_10' });
    assert.deepEqual(await a.crawl({ start_urls: ['http://10.0.0.1/'] }), { code: 400, error: 'url_refused', reason: 'private_address', refused: [{ url: 'http://10.0.0.1/', reason: 'private_address' }] });
    for (const answer_seconds of [19, 'soon', 1e9]) assert.deepEqual(await a.crawl({ answer_seconds, start_urls: ['http://127.0.0.1/'] }), { code: 400, error: 'answer_seconds_must_be_20_to_86400' });
  });
});

// Alone, because it looks for the crawl's process.
test('a crawl whose process is killed goes on in a new one and loses no page', { skip: process.platform !== 'linux' && 'reads /proc' }, async t => {
  const s = await site(t, { '/1': ok, '/slow': (_q, r) => { setTimeout(() => r.end(ok), 4000); } }); let lines = 0; let killed = false;
  const crawl = isolated(isolationPolicy({}));
  const mine = () => readdirSync('/proc').filter(p => { try { return /^\d+$/.test(p) && readFileSync(`/proc/${p}/cmdline`, 'utf8').includes('crawl-child.mjs') && Number(/\) \S (\d+)/.exec(readFileSync(`/proc/${p}/stat`, 'utf8'))[1]) === process.pid; } catch { return false; } });
  const run = crawl({ mode: 'page', start_urls: [s.base + '/1', s.base + '/slow'] }, crawlPolicy(envOf()), { answerBy: Date.now() + 60_000, journal: { crawlId: 'x', lines: [], replace: async () => {}, append: async () => { if (++lines === 2 && !killed) { killed = true; const [pid] = mine(); assert.ok(pid); process.kill(Number(pid), 'SIGKILL'); } } } });
  const out = await run;
  assert.deepEqual([killed, out.status, paths(out.records), out.failures], [true, 'ok', ['/1', '/slow'], []]);
});

describe('every page is accounted for', { concurrency: 4 }, () => {
  const policy = extra => ({ ...crawlPolicy(envOf(extra)) });
  const account = out => { assert.ok(!('error' in out), 'callers take a top-level error as a crawl without records'); return accountOf(out); };
  const accountOf = out => [...paths(out.records), ...paths(out.failures), ...paths(out.refused), ...paths(out.not_tried)].sort();

  test('pages that were not tried when the time ran out are listed, and the status says partial', async t => {
    const all = ['/1', '/2', ...[1, 2, 3, 4, 5, 6].map(i => '/hang' + i)];
    const s = await site(t, { '/1': ok, '/2': ok, ...Object.fromEntries(all.slice(2).map(p => [p, never])) });
    const out = await runCrawl({ mode: 'page', concurrency: 1, start_urls: all.map(p => s.base + p) }, policy({ CRAWL_MAX_SECONDS: '3' }), { answerBy: Date.now() + 18_000 });
    assert.deepEqual([out.status, account(out), out.stats.not_tried], ['partial', all, 5]); assert.ok(out.not_tried.every(p => p.reason === 'time_budget'));
  });

  test('a site whose robots.txt never answers', async t => {
    const dead = await site(t, { '/robots.txt': never }); const s = await site(t, { '/1': ok });
    const urls = [s.base + '/1', ...[1, 2, 3].map(i => dead.base + '/x' + i)];
    const out = await runCrawl({ mode: 'page', concurrency: 1, start_urls: urls }, policy({ CRAWL_MAX_SECONDS: '3' }), { answerBy: Date.now() + 18_000 });
    assert.deepEqual([out.status, account(out)], ['partial', ['/1', '/x1', '/x2', '/x3']]);
  });

  test('mode sitemap with sites that never answer', async t => {
    const dead = await site(t, { '/robots.txt': never, '/sitemap.xml': never }); const s = await site(t, { '/1': ok, '/2': ok });
    const urls = [s.base + '/1', s.base + '/2', ...[1, 2, 3, 4, 5, 6].map(i => dead.base + '/x' + i)];
    const out = await runCrawl({ mode: 'sitemap', concurrency: 1, start_urls: urls }, policy({ CRAWL_MAX_SECONDS: '10' }), { answerBy: Date.now() + 27_000 });
    // A dead site is there twice: its sitemap could not be read, and its page was not tried.
    assert.deepEqual([out.status, [...new Set(account(out))]], ['partial', urls.map(u => new URL(u).pathname).sort()]);
  });

  test('a sitemap of slow pages: those read are returned, the others are named', async t => {
    const all = ['/1', ...[1, 2, 3, 4].map(i => '/hang' + i)]; let s; s = await site(t, { '/sitemap.xml': () => `<urlset>${all.map(p => `<url><loc>${s.base + p}</loc></url>`).join('')}</urlset>`, '/1': ok, ...Object.fromEntries(all.slice(1).map(p => [p, never])) });
    const out = await runCrawl({ mode: 'sitemap', concurrency: 1, start_urls: [s.base + '/'] }, policy({ CRAWL_MAX_SECONDS: '3' }), { answerBy: Date.now() + 18_000 });
    assert.deepEqual([out.status, account(out)], ['partial', all]);
  });

  test('a page whose first try failed when the time ran out is a failure, with its error', async t => {
    const s = await site(t, { '/1': ok, '/err': (_q, r) => { setTimeout(() => { r.statusCode = 503; r.end('x'); }, 3000); } });
    const out = await runCrawl({ mode: 'page', start_urls: [s.base + '/1', s.base + '/err'] }, policy({ CRAWL_MAX_SECONDS: '2' }));
    assert.deepEqual([out.status, account(out), out.failures.length], ['partial', ['/1', '/err'], 1]); assert.match(out.failures[0].error, /503/);
  });

  test('pages below a slow page are named when it holds them up', async t => {
    const s = await site(t, { '/': ok + '<a href=/slow>x</a><a href=/a>x</a>', '/slow': never, '/a': ok + '<a href=/b>x</a>', '/b': ok });
    const out = await runCrawl({ start_urls: [s.base + '/'], max_depth: 3 }, policy({ CRAWL_MAX_SECONDS: '3' }), { answerBy: Date.now() + 18_000 });
    assert.deepEqual(account(out), ['/', '/a', '/b', '/slow']); assert.equal(out.status, 'partial');
  });

  test('a start page beyond max_pages is named, and is no fault', async t => {
    const s = await site(t, { '/1': ok, '/2': ok, '/3': ok });
    const out = await runCrawl({ mode: 'page', max_pages: 2, start_urls: ['/1', '/2', '/3'].map(p => s.base + p) }, policy());
    assert.deepEqual([out.status, out.stats.stopped, out.not_tried], ['ok', 'max_pages', [{ url: s.base + '/3', reason: 'page_limit' }]]);
  });

  test('a page that Firecrawl could not render is not ok, nor one beyond the render limit', async t => {
    const spa = '<html><body><div id="root"></div><script>1</script></body></html>'; const s = await site(t, { '/1': spa, '/2': spa }); const fc = { FIRECRAWL_URL: 'http://127.0.0.1:1' };
    const down = await runCrawl({ mode: 'page', start_urls: [s.base + '/1'] }, policy(fc), { firecrawlFetcher: async () => { throw Error('down'); } }); assert.equal(down.status, 'partial');
    const firecrawlFetcher = async (_u, { body }) => Response.json({ success: true, data: { rawHtml: ok, metadata: { url: JSON.parse(body).url, statusCode: 200 } } });
    const spent = await runCrawl({ mode: 'page', concurrency: 1, start_urls: [s.base + '/1', s.base + '/2'] }, policy({ ...fc, FIRECRAWL_MAX_RENDERS: '1' }), { firecrawlFetcher });
    assert.equal(spent.status, 'partial'); assert.ok(spent.limitations.some(l => /renders per crawl/.test(l)));
  });

  test('a page has the same text with and without a <body> tag', async t => {
    const s = await site(t, { '/with': `<!doctype html><title>t</title><body><p>${words}</p></body>`, '/without': `<!doctype html><title>t</title><p>${words}</p>` });
    const out = await runCrawl({ mode: 'page', start_urls: [s.base + '/with', s.base + '/without'] }, policy());
    assert.equal(out.records.length, 2); assert.ok(out.records[0].text.length > 1000); assert.equal(out.records[0].text, out.records[1].text);
  });

  test('a page without a <body> tag that can be read is not sent to Firecrawl', async t => {
    const s = await site(t, { '/': `<!doctype html><title>t</title><p>${words}</p><script>1</script>` }); let asked = 0;
    const out = await runCrawl({ mode: 'page', start_urls: [s.base + '/'] }, policy({ FIRECRAWL_URL: 'http://127.0.0.1:1' }), { firecrawlFetcher: async () => { asked++; throw Error('down'); } });
    assert.deepEqual([asked, out.status, out.records[0].fetched_via], [0, 'ok', 'http']);
  });

  test('a page can name a property "constructor"', async t => {
    const s = await site(t, { '/': `<html><body><div itemscope itemtype="https://schema.org/Product"><i itemprop="constructor __proto__">x</i><b itemprop="name">Thing</b></div></body></html>` });
    const out = await runCrawl({ mode: 'page', start_urls: [s.base + '/'] }, policy()); assert.equal(out.records[0]?.product.name, 'Thing');
  });

  test('a link repeated 30,000 times is one link, and one of 100,000 characters is left out', async t => {
    const s = await site(t, { '/': `<html><head><base href="/sub/"></head><body>${'<a href="a">x</a>'.repeat(30_000)}<a href="/b?${'utm_x=1&'.repeat(12_000)}">x</a></body></html>`, '/sub/a': ok });
    const from = Date.now(); const out = await runCrawl({ start_urls: [s.base + '/'] }, policy());
    assert.deepEqual([paths(out.records), out.stats.links_not_followed.too_long], [['/', '/sub/a'], 1]); assert.ok(Date.now() - from < 15_000, `${Date.now() - from} ms`);
  });

  test('in the browser one image that leads nowhere does not cost the page; a private one does', { skip: !haveBrowser && 'Chromium is not installed' }, async t => {
    const s = await site(t, { '/dead': ok + '<img src=/pixel>', '/private': ok + '<img src=/inside>', '/pixel': (_q, r) => { r.statusCode = 302; r.setHeader('location', 'http://no-such-name.invalid/x.gif'); r.end(); }, '/inside': (_q, r) => { r.statusCode = 302; r.setHeader('location', 'http://10.1.2.3/x.gif'); r.end(); } });
    const out = await runCrawl({ mode: 'page', render: 'browser', start_urls: [s.base + '/dead', s.base + '/private'] }, policy({ CRAWL_BROWSER: 'true', ...(exe ? { CRAWL_BROWSER_EXECUTABLE: exe } : {}) }));
    assert.deepEqual([paths(out.records), out.refused], [['/dead'], [{ url: s.base + '/private', reason: 'non_public_hop' }]]);
  });

  test('a record that would fill the report is cut and says so', async t => {
    const s = await site(t, { '/': `<html><head><title>${'x'.repeat(2_000_000)}</title></head><body>${words}</body></html>` });
    const out = await runCrawl({ mode: 'page', start_urls: [s.base + '/'] }, policy()); assert.deepEqual([out.records[0].truncated, out.records[0].title.length], [true, 5000]);
  });
});
