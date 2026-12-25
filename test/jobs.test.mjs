// Durable jobs (docs/JOBS.md). The restart tests run the real server as a child process, stop it in the middle of a job
// and start it again on the same directory. The site is the local fixture; no internet.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import dns from 'node:dns/promises';
import { syncBuiltinESMExports } from 'node:module';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { startFixture } from './fixture-site.mjs';
import { runCrawl, crawlPolicy, usableLines } from '../src/crawl.mjs';
import { clientIdFromToken } from '../src/client.mjs';
import { JobRunner, jobsPolicy } from '../src/jobs.mjs';
import { createServer } from '../src/server.mjs';

const TOKEN = 'test-token-0123456789abcdef'; const OTHER = 'other-token-0123456789abcdef';
const SERVER = fileURLToPath(new URL('../src/server.mjs', import.meta.url));
const auth = (token = TOKEN) => ({ authorization: 'Bearer ' + token, 'content-type': 'application/json' });
const tempDir = t => { const d = mkdtempSync(join(tmpdir(), 'crawlee-jobs-')); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const until = async (what, fn, ms = 180_000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw Error('timed out waiting for ' + what); await delay(25); } };
const freePort = async () => { const s = http.createServer().listen(0, '127.0.0.1'); await once(s, 'listening'); const { port } = s.address(); s.close(); return port; };

async function site(t, opts = {}) {
  const f = await startFixture({ perPage: 10, ...opts }); const hits = {};
  f.server.on('request', req => { hits[req.url] = (hits[req.url] || 0) + 1; });
  t.after(() => { f.server.closeAllConnections(); f.server.close(); });
  return { ...f, hits };
}

// The real server in its own process. stop(signal) resolves once it is gone.
async function boot(t, dir, env = {}) {
  const port = await freePort();
  const child = spawn(process.execPath, [SERVER], { stdio: ['ignore', 'ignore', 'pipe'], env: { PATH: process.env.PATH, HOME: tmpdir(), CRAWL_TOKEN: TOKEN, CRAWL_PORT: String(port), CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_MAX_CONCURRENCY: '2', CRAWL_JOBS_DIR: dir, ...env } });
  let log = ''; child.stderr.on('data', d => { log += d; });
  const gone = once(child, 'exit');
  t.after(async () => { child.kill('SIGKILL'); await gone; });
  const base = `http://127.0.0.1:${port}`;
  await until('the server to listen', () => fetch(base + '/healthz').then(r => r.ok, () => false));
  const post = (body, path = '/v1/jobs') => fetch(base + path, { method: 'POST', headers: auth(), body: JSON.stringify(body) });
  const submit = async body => { const r = await post(body); const out = await r.json(); assert.equal(r.status, 202, JSON.stringify(out)); return out.job_id; };
  const job = async id => (await fetch(`${base}/v1/jobs/${id}`, { headers: auth() })).json();
  return {
    base, submit, job, log: () => log,
    stop: async signal => { child.kill(signal); await gone; },
    pagesDone: (id, n) => until(`${n} finished pages`, async () => { const j = await job(id); assert.equal(j.result, undefined, 'the job finished before the test could stop the server'); return j.progress?.pages_done >= n; }),
    ended: id => until('the job to end', async () => { const j = await job(id); return ['finished', 'failed'].includes(j.status) && j; }),
  };
}

const request = base => ({ start_urls: [base + '/inventory'], mode: 'crawl', profile: 'vehicle', include_patterns: [base + '/inventory/*'], max_pages: 40, max_depth: 3, concurrency: 2 });
// The report without what differs between any two runs: ids, times and page order. A duplicate pair can be kept under either URL.
const comparable = r => {
  const { crawl_id, stats: { seconds, ...stats }, records, refused, failures, ...rest } = r;
  const rec = ({ listing_url, duplicate_urls, capture_id, sha256, fetched_at, extracted_at, ...x }) => ({ ...x, urls: [listing_url, ...(duplicate_urls || [])].sort() });
  const sorted = a => a.map(x => JSON.stringify(x)).sort();
  return { ...rest, stats, records: sorted(records.map(rec)), refused: sorted(refused), failures: sorted(failures) };
};
const straight = (body, env = {}) => runCrawl(body, crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_MAX_CONCURRENCY: '2', ...env }));

test('a job killed twice in the middle ends with the same report as an uninterrupted crawl', async t => {
  const s = await site(t, { n: 20, delayMs: 60 }); const dir = tempDir(t);
  const body = request(s.base);
  const want = comparable(await straight(body));
  assert.equal(want.stats.duplicates, 1);
  for (const k of Object.keys(s.hits)) delete s.hits[k];

  let srv = await boot(t, dir);
  const id = await srv.submit(body); assert.match(id, /^[0-9a-f]{48}$/);
  await srv.pagesDone(id, 4); await srv.stop('SIGKILL');
  const linesAtStop = readFileSync(join(dir, id + '.journal'), 'utf8').split('\n').filter(l => l.includes('"key"')).map(l => JSON.parse(l).key);
  srv = await boot(t, dir);
  assert.equal((await srv.job(id)).restarts, 1);
  await srv.pagesDone(id, 12); await srv.stop('SIGTERM');
  srv = await boot(t, dir);
  const done = await srv.ended(id);

  assert.equal(done.status, 'finished'); assert.equal(done.restarts, 2);
  assert.deepEqual(comparable(done.result), want);
  assert.equal(JSON.parse(readFileSync(join(dir, id + '.job.json'), 'utf8')).crawl_id, done.result.crawl_id);
  // Finished pages were not fetched again (a duplicate whose original was unfinished may be).
  for (const key of linesAtStop.filter(k => !k.includes('dup-of-1'))) assert.equal(s.hits[new URL(key).pathname + new URL(key).search], 1, key);
  assert.ok(!existsSync(join(dir, id + '.journal')), 'the journal is removed once the result is saved');
  // A finished job is still there after another restart, and is not run again.
  const hits = JSON.stringify(s.hits); await srv.stop('SIGTERM'); srv = await boot(t, dir);
  assert.deepEqual(await srv.job(id), done); await delay(200); assert.equal(JSON.stringify(s.hits), hits);
});

test('jobs waiting at a restart run afterwards, in order', async t => {
  const s = await site(t, { n: 6, delayMs: 60 }); const dir = tempDir(t);
  let srv = await boot(t, dir);
  const ids = []; for (let i = 0; i < 3; i++) ids.push(await srv.submit(request(s.base)));
  assert.deepEqual((await (await fetch(srv.base + '/healthz')).json()).jobs, { queued: 2, running: 1 });
  await srv.pagesDone(ids[0], 1); await srv.stop('SIGKILL');
  srv = await boot(t, dir);
  const out = []; for (const id of ids) out.push(await srv.ended(id));
  assert.deepEqual(out.map(j => j.status), ['finished', 'finished', 'finished']);
  assert.deepEqual(out.map(j => j.restarts), [1, 0, 0]);
  assert.ok(out[0].finished_at <= out[1].started_at && out[1].finished_at <= out[2].started_at);
});

test('the page limit and the time limit cover the whole job, not each start', async t => {
  const s = await site(t, { n: 20, delayMs: 100, duplicate: false }); const dir = tempDir(t);
  let srv = await boot(t, dir);
  const pages = await srv.submit({ ...request(s.base), max_pages: 9 });
  await srv.pagesDone(pages, 5); await srv.stop('SIGKILL');
  srv = await boot(t, dir);
  const p = await srv.ended(pages);
  assert.equal(p.result.stats.pages_fetched, 9); assert.equal(p.result.stats.stopped, 'max_pages');
  await srv.stop('SIGTERM');

  const slow = await site(t, { n: 60, delayMs: 500, duplicate: false }); const env = { CRAWL_MAX_SECONDS: '8', CRAWL_MAX_CONCURRENCY: '1' };
  srv = await boot(t, dir, env);
  const timed = await srv.submit({ ...request(slow.base), max_pages: 40, concurrency: 1 });
  await srv.pagesDone(timed, 8); await srv.stop('SIGKILL');
  const used = Math.max(...readFileSync(join(dir, timed + '.journal'), 'utf8').trim().split('\n').map(l => JSON.parse(l).r || 0));
  srv = await boot(t, dir, env);
  const q = await srv.ended(timed);
  assert.equal(q.result.stats.stopped, 'time_budget');
  assert.ok(q.result.stats.seconds * 1000 < used + 7_000, `the second start must not get the full 8 s again: used ${used} ms, then ${q.result.stats.seconds} s in all`);
});

test('sitemap mode: discovery is not repeated after a restart', async t => {
  const s = await site(t, { n: 12, delayMs: 60 }); const dir = tempDir(t);
  const body = { start_urls: [s.base + '/sitemap.xml'], mode: 'sitemap', profile: 'vehicle', max_pages: 20, concurrency: 2 };
  const want = comparable(await straight(body)); const before = s.hits['/sitemap.xml'];
  let srv = await boot(t, dir);
  const id = await srv.submit(body);
  await srv.pagesDone(id, 3); await srv.stop('SIGKILL'); srv = await boot(t, dir);
  assert.deepEqual(comparable((await srv.ended(id)).result), want);
  assert.equal(s.hits['/sitemap.xml'], before + 1);
});

test('a journal with a torn last line and a damaged line still gives the full report', async t => {
  const s = await site(t, { n: 12, delayMs: 60 }); const dir = tempDir(t);
  const want = comparable(await straight(request(s.base)));
  let srv = await boot(t, dir);
  const id = await srv.submit(request(s.base));
  await srv.pagesDone(id, 5); await srv.stop('SIGKILL');
  const file = join(dir, id + '.journal'); const lines = readFileSync(file, 'utf8').trim().split('\n');
  const at = lines.findIndex(l => /"key":"[^"]*\/inventory\/\d/.test(l)); lines[at] = lines[at].slice(0, 40);
  writeFileSync(file, lines.join('\n') + '\n'); appendFileSync(file, '{"key":"' + s.base + '/inventory/11","fx":[["rec');
  srv = await boot(t, dir);
  assert.deepEqual(comparable((await srv.ended(id)).result), want);
});

test('captures made before and after a restart are all readable and counted', async t => {
  const s = await site(t, { n: 8, delayMs: 60 }); const dir = tempDir(t); const env = { CRAWL_CAPTURE_DIR: tempDir(t) };
  let srv = await boot(t, dir, env);
  const id = await srv.submit({ ...request(s.base), capture: true });
  await srv.pagesDone(id, 5); await srv.stop('SIGKILL'); srv = await boot(t, dir, env);
  const { result } = await srv.ended(id);
  assert.equal(result.records.length, 8); assert.equal(result.capture.stored, 8);
  for (const r of result.records) {
    const meta = await fetch(`${srv.base}/v1/captures/${r.capture_id}/meta`, { headers: auth() });
    assert.equal(meta.status, 200); assert.equal((await meta.json()).crawl_id, result.crawl_id);
  }
});

test('journal lines that cannot be replayed are dropped, everything else is kept', () => {
  const [A, B] = ['http://a.test/1', 'http://a.test/2'];
  const seeds = { seeds: [A], fx: [] }; const rec = { key: A, links: [], fx: [['record', { duplicate_urls: [] }, 'VIN1']] }; const dup = { key: B, links: [[A, 1]], fx: [['duplicate', 'VIN1', B]] };
  assert.deepEqual(usableLines([seeds, dup]), [seeds]);
  assert.deepEqual(usableLines([seeds, dup, rec]), [seeds, dup, rec]);
  assert.deepEqual(usableLines([rec, dup]), [], 'nothing can be replayed without the start list');
  for (const bad of [null, 5, { ...rec, fx: 5 }, { ...rec, fx: [null] }, { ...rec, fx: [['add', '__proto__', 'x', 1]] }, { ...rec, fx: [['add', 'run', '__proto__', 1]] }, { ...rec, fx: [['constructor']] },
    { ...rec, fx: [['record', null, null]] }, { ...rec, links: 'x' }, { ...rec, links: [['not a url', 1]] }, { ...rec, key: 'nope' }]) assert.deepEqual(usableLines([seeds, bad, rec]), [seeds], JSON.stringify(bad));
  assert.equal({}.x, undefined);
});

// ---- one process: routes, limits and failures ----
async function serve(t, env = {}, crawl) {
  const server = createServer({ env: { CRAWL_TOKEN: TOKEN, CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', ...env }, ...(crawl && { crawl }) }).listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.closeAllConnections(); server.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (body, path = '/v1/jobs') => fetch(base + path, { method: 'POST', headers: auth(), body: JSON.stringify(body) });
  const get = (id, token) => fetch(`${base}/v1/jobs/${id}`, { headers: auth(token) });
  const ended = id => until('the job to end', async () => { const j = await (await get(id)).json(); return ['finished', 'failed'].includes(j.status) && j; });
  return { base, post, get, ended, server };
}
const OK = { start_urls: ['http://127.0.0.1/'] };

test('jobs are off by default: the routes do not exist and healthz is unchanged', async t => {
  const { base, post, get } = await serve(t);
  const made = await post(OK); assert.equal(made.status, 404); assert.deepEqual(await made.json(), { error: 'not_found' });
  assert.equal((await get('a'.repeat(48))).status, 404);
  assert.ok(!('jobs' in await (await fetch(base + '/healthz')).json()));
});

test('bad requests and refused addresses are answered at once and nothing is stored', async t => {
  const dir = tempDir(t); const { post, get, base } = await serve(t, { CRAWL_JOBS_DIR: dir });
  assert.equal((await post({})).status, 400);
  const refused = await post({ start_urls: ['http://169.254.169.254/latest'] });
  assert.equal(refused.status, 400); assert.equal((await refused.json()).error, 'url_refused');
  assert.equal((await fetch(base + '/v1/jobs', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401);
  for (const id of ['x', '../../etc/passwd', 'A'.repeat(48), 'a'.repeat(47), 'a'.repeat(48) + '?x']) assert.equal((await get(encodeURIComponent(id))).status, 400, id);
  assert.equal((await get('a'.repeat(48))).status, 404);
  assert.deepEqual(readdirSync(dir), []);
});

test('files are private, a job is only visible to the token that made it, and crawl errors become the job\'s error', async t => {
  const dir = tempDir(t); let fail = null;
  const crawl = async () => { if (fail) throw fail; return { status: 'ok', records: [] }; };
  const { post, get, ended } = await serve(t, { CRAWL_JOBS_DIR: dir }, crawl);
  const { job_id: id } = await (await post(OK)).json();
  assert.deepEqual((await ended(id)).result, { status: 'ok', records: [] });
  for (const f of readdirSync(dir)) assert.equal(statSync(join(dir, f)).mode & 0o777, 0o600, f);
  assert.ok(!readdirSync(dir).some(f => readFileSync(join(dir, f), 'utf8').includes(TOKEN)));
  fail = Error('browser_unavailable'); assert.equal((await ended((await (await post(OK)).json()).job_id)).error, 'browser_unavailable');
  fail = Error('secret detail'); const j = await ended((await (await post(OK)).json()).job_id);
  assert.equal(j.status, 'failed'); assert.equal(j.error, 'crawl_failed'); assert.ok(!JSON.stringify(j).includes('secret'));
  const other = await serve(t, { CRAWL_JOBS_DIR: dir, CRAWL_TOKEN: OTHER });
  const foreign = await other.get(id, OTHER); assert.equal(foreign.status, 404); assert.deepEqual(await foreign.json(), { error: 'job_not_found' });
  assert.equal((await get(id)).status, 200);
});

test('a job shares the one crawl slot with /v1/crawl and does not use up its queue', async t => {
  const gates = []; let active = 0, most = 0;
  const crawl = async () => { most = Math.max(most, ++active); await new Promise(r => gates.push(r)); active--; return { status: 'ok' }; };
  const { base, post } = await serve(t, { CRAWL_JOBS_DIR: tempDir(t), CRAWL_MAX_QUEUED: '1', CRAWL_JOBS_MAX_QUEUED: '2' }, crawl);
  const first = post(OK, '/v1/crawl'); await until('the crawl to start', () => gates.length === 1);
  assert.equal((await post(OK)).status, 202); assert.equal((await post(OK)).status, 202);
  const full = await post(OK); assert.equal(full.status, 429); assert.deepEqual(await full.json(), { error: 'jobs_full' });
  const second = post(OK, '/v1/crawl');   // takes the one waiting place even though a job is in line
  await until('it to queue', async () => (await (await fetch(base + '/healthz')).json()).queued === 2);
  assert.equal((await post(OK, '/v1/crawl')).status, 429);
  for (let i = 0; i < 4; i++) { await until('the next crawl', () => gates.length > i); gates[i](); }
  assert.equal((await first).status, 200); assert.equal((await second).status, 200); assert.equal(most, 1);
});

test('the store cap, retention and an unusable directory', async t => {
  const dir = tempDir(t); const crawl = async () => ({ status: 'ok' });
  const a = await serve(t, { CRAWL_JOBS_DIR: dir, CRAWL_JOBS_MAX_STORED: '1' }, crawl);
  const { job_id: id } = await (await a.post(OK)).json(); await a.ended(id);
  const full = await a.post(OK); assert.equal(full.status, 429); assert.deepEqual(await full.json(), { error: 'job_store_full' });

  const runner = new JobRunner(jobsPolicy({ CRAWL_JOBS_DIR: dir }), { run: crawl, acquire: async () => {}, release: () => {} }); t.after(() => runner.close());
  await runner.ready; const day = 86_400_000;
  await runner.sweep(Date.now() + 6.9 * day); assert.equal(readdirSync(dir).length, 2);
  await runner.sweep(Date.now() + 7.1 * day); assert.deepEqual(readdirSync(dir), []);

  const missing = await serve(t, { CRAWL_JOBS_DIR: join(dir, 'missing') }, crawl);
  const r = await missing.post(OK); assert.equal(r.status, 503); assert.deepEqual(await r.json(), { error: 'jobs_unavailable' });
});

test('a job that keeps stopping the server fails after 3 starts without progress, not with progress', async t => {
  const dir = tempDir(t); const ID = c => c.repeat(48);
  const put = (id, lines) => { writeFileSync(join(dir, id + '.job.json'), JSON.stringify({ job_id: id, crawl_id: 'c', client_id: clientIdFromToken(TOKEN), created_at: new Date().toISOString(), request: OK })); writeFileSync(join(dir, id + '.journal'), lines.map(l => JSON.stringify(l) + '\n').join('')); };
  const start = { start: '2026-12-01T00:00:00.000Z' }; const seeds = { seeds: ['http://a.test/'], fx: [], t: 1, r: 0 }; const pageLine = { key: 'http://a.test/', fx: [], links: [], t: 1, r: 1 };
  put(ID('a'), [start, seeds, start, start]); put(ID('b'), [start, seeds, start, pageLine, start, start]); put(ID('c'), [start, start]);
  writeFileSync(join(dir, ID('d') + '.job.json'), '{"job_id":');   // damaged: ignored, not fatal, not deleted
  const ran = []; const crawl = async (_b, _p, { journal }) => { ran.push(journal.lines.length); return { status: 'ok' }; };
  const { ended, get } = await serve(t, { CRAWL_JOBS_DIR: dir }, crawl);
  const a = await ended(ID('a')); assert.equal(a.status, 'failed'); assert.equal(a.error, 'restart_limit');
  assert.equal((await ended(ID('b'))).status, 'finished'); assert.equal((await ended(ID('c'))).status, 'finished');
  assert.deepEqual(ran, [2, 0]);
  assert.equal((await get(ID('d'))).status, 404); assert.ok(existsSync(join(dir, ID('d') + '.job.json')));
});

test('a result that cannot be saved is reported, not lost silently', { skip: process.getuid?.() === 0 && 'root ignores directory permissions' }, async t => {
  let dir; t.after(() => chmodSync(dir, 0o700)); dir = tempDir(t);   // writable again before it is removed
  const { post, ended } = await serve(t, { CRAWL_JOBS_DIR: dir }, async () => { chmodSync(dir, 0o500); return { status: 'ok' }; });
  const j = await ended((await (await post(OK)).json()).job_id);
  assert.equal(j.status, 'failed'); assert.equal(j.error, 'job_store_write_failed');
});

// ---- the journal itself, without a server: cut it after every line and continue ----
const memoryJournal = lines => { const j = { crawlId: 'job-1', lines, saved: [...lines], append: async l => { j.saved.push(JSON.parse(JSON.stringify(l))); }, replace: async ls => { j.saved = [...ls]; } }; return j; };

test('a journal cut after any line leads to the same report, and to the same journal when cut again', async t => {
  const s = await site(t, { n: 9, perPage: 4 }); const body = request(s.base); const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const want = comparable(await runCrawl(body, policy)); const whole = memoryJournal([]);
  assert.deepEqual(comparable(await runCrawl(body, policy, { journal: whole })), want, 'keeping a journal does not change the report');
  assert.ok(whole.saved.length > 12);
  for (let n = 0; n <= whole.saved.length; n++) {
    const once = memoryJournal(whole.saved.slice(0, n));
    assert.deepEqual(comparable(await runCrawl(body, policy, { journal: once })), want, `cut after ${n} lines`);
    const twice = memoryJournal(once.saved.slice(0, Math.ceil((n + once.saved.length) / 2)));
    assert.deepEqual(comparable(await runCrawl(body, policy, { journal: twice })), want, `cut after ${n} lines, then again`);
  }
});

test('failures, Firecrawl renders and the render budget carry over', async t => {
  const shell = '<!doctype html><html><head><title>Loading</title><script src="/a.js"></script></head><body><div id="root"></div><noscript>Please enable JavaScript.</noscript></body></html>';
  const web = http.createServer((req, res) => {
    const p = req.url; res.setHeader('content-type', 'text/html');
    if (p === '/robots.txt') return res.end('User-agent: *\nAllow: /\n');
    if (p === '/') return res.end(`<title>Index</title><p>${'Our stock list. '.repeat(30)}</p>` + '<a href="/gone">gone</a>' + [1, 2, 3, 4, 5].map(i => `<a href="/spa/${i}">item ${i}</a>`).join(''));
    if (p.startsWith('/spa/')) return res.end(shell);
    res.statusCode = 403; res.end('no');
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`; let renders = 0;
  const firecrawlFetcher = async (_u, init) => { renders++; const { url } = JSON.parse(init.body); if (url.endsWith('/gone')) return Response.json({ success: false }, { status: 500 }); return Response.json({ success: true, data: { rawHtml: `<title>Item</title><h1>Rendered ${url}</h1>`, metadata: { url, statusCode: 200 } } }); };
  const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', FIRECRAWL_URL: 'http://127.0.0.1:1', FIRECRAWL_API_KEY: 'fc-test-key', FIRECRAWL_MAX_RENDERS: '3' });
  const body = { start_urls: [base + '/'], mode: 'crawl', max_depth: 1, concurrency: 1 };
  const whole = memoryJournal([]); const want = await runCrawl(body, policy, { journal: whole, firecrawlFetcher }); const budget = renders;
  assert.ok(want.firecrawl.render_budget_skips > 0 && want.stats.failures > 0, JSON.stringify([want.stats, want.firecrawl]));
  for (let n = 1; n <= whole.saved.length; n++) {
    const before = whole.saved.slice(0, n).flatMap(l => l.fx).filter(e => e[1] === 'firecrawl' && e[2] === 'rendered').length; renders = 0;
    const got = await runCrawl(body, policy, { journal: memoryJournal(whole.saved.slice(0, n)), firecrawlFetcher });
    const { seconds: _a, ...a } = got.stats; const { seconds: _b, ...b } = want.stats;
    assert.deepEqual(a, b, `cut after ${n} lines`); assert.deepEqual(got.firecrawl, want.firecrawl); assert.ok(before + renders <= budget, 'no more renders than one crawl may use');
  }
});

// Each listing is linked twice (picture and title), next to a menu, a page robots.txt disallows and one that needs rendering.
async function doubledSite(t, n = 4) {
  const hits = {}; const menu = '<a href="/">home</a><a href="/about">about</a><a href="/private/x">x</a>';
  const web = http.createServer((req, res) => {
    hits[req.url] = (hits[req.url] || 0) + 1; res.setHeader('content-type', 'text/html');
    if (req.url === '/robots.txt') return res.end('User-agent: *\nDisallow: /private/\n');
    res.end(`<title>${encodeURIComponent(req.url)}</title><p>${'Some words. '.repeat(40)}</p>${menu}` + (req.url === '/' ? Array.from({ length: n }, (_, i) => `<a href="/item/${i}">pic</a><a href="/item/${i}">title</a>`).join('') : '<a href="/item/1">1</a>'));
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  return { base: `http://127.0.0.1:${web.address().port}`, hits };
}

test('links repeated on a page, the page limit and robots.txt give the same report after a cut, with and without rendering', async t => {
  const { base } = await doubledSite(t);
  const firecrawlFetcher = async (_u, init) => { const { url } = JSON.parse(init.body); return Response.json({ success: true, data: { rawHtml: await (await fetch(url)).text(), metadata: { url, statusCode: 200 } } }); };
  const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', FIRECRAWL_URL: 'http://127.0.0.1:1', FIRECRAWL_API_KEY: 'fc-test-key', FIRECRAWL_MAX_RENDERS: '50' });
  const view = r => ({ stats: { ...r.stats, seconds: 0 }, urls: r.records.map(x => x.url ?? x.listing_url).sort(), refused: r.refused.map(x => x.url + x.reason).sort(), failures: r.failures });
  for (const render of ['never', 'always']) for (const max_pages of [3, 40]) {
    const body = { start_urls: [base + '/'], mode: 'crawl', max_depth: 2, concurrency: 1, render, max_pages };
    const whole = memoryJournal([]); const want = view(await runCrawl(body, policy, { journal: whole, firecrawlFetcher }));
    assert.deepEqual(want, view(await runCrawl(body, policy, { firecrawlFetcher })), 'the journal changes nothing');
    for (let n = 0; n <= whole.saved.length; n++) assert.deepEqual(view(await runCrawl(body, policy, { journal: memoryJournal(whole.saved.slice(0, n)), firecrawlFetcher })), want, `render=${render} max_pages=${max_pages} cut after ${n} lines`);
    const links = whole.saved.flatMap(l => l.links ?? []).map(([u]) => u); assert.equal(new Set(links).size, links.length, 'each link is saved once');
  }
});

test('a resumed job keeps to max_pages with several pages at a time; a robots.txt refusal or a retry costs no page', async t => {
  const hits = new Map();
  const web = http.createServer((req, res) => {
    hits.set(req.url, (hits.get(req.url) || 0) + 1);
    if (req.url === '/robots.txt') return setTimeout(() => res.end('User-agent: *\nDisallow: /private/\n'), 200);   // slow, so other pages are already waiting for a place
    const failing = req.url === '/p2' && hits.get('/p2') === 1;   // fails once, then works
    setTimeout(() => { res.writeHead(failing ? 500 : 200, { 'content-type': 'text/html' }); res.end('<title>Page</title>'); }, 5);
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const names = ['/private/a', '/p1', '/p2', '/private/b', ...Array.from({ length: 20 }, (_, i) => `/p${i + 3}`)];
  const lines = [{ seeds: [base + '/'], fx: [], t: 1, r: 0 }, { key: base + '/', fx: [['add', 'run', 'pages', 1]], links: names.map(p => [base + p, 1]), t: 2, r: 1 }];
  for (const concurrency of [1, 2, 5]) {
    hits.clear();
    const out = await runCrawl({ start_urls: [base + '/'], mode: 'crawl', max_pages: 6, max_depth: 1, concurrency }, policy, { journal: memoryJournal(lines) });
    const fetched = [...hits.keys()].filter(p => p !== '/robots.txt');
    assert.equal(out.stats.pages_fetched, 6, `concurrency ${concurrency}: ${fetched}`); assert.equal(fetched.length, 5, 'one page was fetched before the restart');
    assert.equal(hits.get('/p2'), 2); assert.deepEqual(out.failures, []); assert.ok(!fetched.some(p => p.startsWith('/private/')));
  }
  // Two places left and exactly two pages that may be fetched: the one that waits gets the place the refused page gives back.
  const few = [lines[0], { ...lines[1], links: lines[1].links.slice(0, 3) }];
  const out = await runCrawl({ start_urls: [base + '/'], mode: 'crawl', max_pages: 3, max_depth: 1, concurrency: 5 }, policy, { journal: memoryJournal(few) });
  assert.equal(out.stats.pages_fetched, 3); assert.deepEqual(out.refused, [{ url: base + '/private/a', reason: 'skipped_robotsTxt' }]);
});

test('after a restart every address is checked before its host is contacted, robots.txt included', async t => {
  const { base, hits } = await doubledSite(t); const inside = base.replace('127.0.0.1', 'localhost');   // private and not on the allow-list
  const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const page = { key: base, fx: [], links: [[inside + '/a', 1], [inside + '/b', 1], [inside + '/a', 1]], t: 1, r: 1 };
  const journal = memoryJournal([{ seeds: [base + '/', inside + '/seed'], fx: [], t: 1, r: 0 }, page]);
  const out = await runCrawl({ start_urls: [base + '/'], mode: 'crawl' }, policy, { journal });
  assert.deepEqual(hits, {}); assert.deepEqual(out.failures.map(f => [f.url, f.error]), ['/seed', '/a', '/b'].map(p => [inside + p, 'port_not_allowed']));
  assert.equal(journal.saved.length, 5, 'each refusal is settled in the journal');
});

test('damaged or strange files hide only their own job and never block the server', async t => {
  const dir = tempDir(t); const ID = c => c.repeat(48); const file = (c, ext) => join(dir, `${ID(c)}.${ext}`);
  const put = c => writeFileSync(file(c, 'job.json'), JSON.stringify({ job_id: ID(c), crawl_id: 'c', client_id: clientIdFromToken(TOKEN), created_at: '2026-12-01T00:00:00.000Z', request: OK }));
  'abcdef'.split('').forEach(put);
  writeFileSync(file('a', 'journal'), '{"key":"x","fx":5}\n5\nnull\n{"key":"http://a.test/","fx":[null]}\n');   // damaged lines: the job starts over
  mkdirSync(file('b', 'journal')); symlinkSync('/dev/zero', file('c', 'journal'));
  writeFileSync(file('d', 'result.json'), '5');
  writeFileSync(file('e', 'result.json'), JSON.stringify({ result: { status: 'ok' }, finished_at: new Date().toISOString(), starts: 1 })); writeFileSync(file('e', 'journal'), '{"start":"x"}\n'); mkdirSync(join(dir, '.tmp-x'));
  execFileSync('mkfifo', [file('9', 'job.json')]);
  const { get, ended } = await serve(t, { CRAWL_JOBS_DIR: dir }, async () => ({ status: 'ok' }));
  for (const c of 'adef') assert.equal((await ended(ID(c))).status, 'finished', c);
  for (const c of 'bc9') assert.equal((await get(ID(c))).status, 404, c);
  assert.ok(!existsSync(file('e', 'journal')), 'a journal left next to a saved result is removed');
});

test('addresses that end in more than one slash are not mixed up after a cut', async t => {
  const links = { '/': ['/cars//', '/a', '/cars/', '/b'], '/a': ['/cars//'], '/b': ['/cars//', '/cars//?page=2'] };
  const web = http.createServer((req, res) => { res.setHeader('content-type', 'text/html'); res.end(req.url === '/robots.txt' ? 'User-agent: *\nAllow: /\n' : `<title>x</title><p>${'Some words. '.repeat(40)}</p>` + (links[req.url] ?? []).map(h => `<a href="${h}">x</a>`).join('')); }).listen(0, '127.0.0.1');
  await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' }); const body = { start_urls: [`http://127.0.0.1:${web.address().port}/`], mode: 'crawl', concurrency: 1 };
  const urls = r => r.records.map(x => x.url).sort(); const whole = memoryJournal([]); const want = urls(await runCrawl(body, policy, { journal: whole }));
  assert.equal(want.length, 6, want.join()); assert.equal(new Set(want).size, 6);
  for (let n = 1; n <= whole.saved.length; n++) assert.deepEqual(urls(await runCrawl(body, policy, { journal: memoryJournal(whole.saved.slice(0, n)) })), want, `cut after ${n} lines`);
});

test('DNS that answers late after a restart is waited for', async t => {
  let asked = 0; const real = dns.lookup; t.after(() => { dns.lookup = real; syncBuiltinESMExports(); });
  dns.lookup = async (...a) => { if (a[0] === 'late.test' && ++asked < 3) throw Object.assign(Error('late'), { code: 'EAI_AGAIN' }); return a[0] === 'late.test' ? [{ address: '10.0.0.1', family: 4 }] : real(...a); }; syncBuiltinESMExports();
  const out = await runCrawl({ start_urls: ['http://late.test/'], mode: 'crawl' }, { ...crawlPolicy({}), dnsRetryMs: 1 }, { journal: memoryJournal([{ seeds: ['http://late.test/'], fx: [], t: 1, r: 0 }]) });
  assert.equal(asked, 3); assert.equal(out.failures[0].error, 'private_address', 'the answer that finally came is the one used');
});

test('a job whose files cannot be written keeps its progress and is tried again after a restart', async t => {
  const dir = tempDir(t); const id = 'a'.repeat(48); const line = JSON.stringify({ key: 'http://a.test/', fx: [], links: [], t: 1, r: 1 });
  writeFileSync(join(dir, id + '.job.json'), JSON.stringify({ job_id: id, crawl_id: 'c', client_id: clientIdFromToken(TOKEN), created_at: '2026-12-01T00:00:00.000Z', request: OK }));
  writeFileSync(join(dir, id + '.journal'), line + '\n');
  const block = join(dir, `.tmp-${id}.journal`); mkdirSync(block); writeFileSync(join(block, 'x'), '');   // the journal rewrite cannot open its temporary file
  const first = await serve(t, { CRAWL_JOBS_DIR: dir }, async () => ({ status: 'ok' }));
  const j = await first.ended(id); assert.equal(j.error, 'job_store_write_failed');
  assert.equal(readFileSync(join(dir, id + '.journal'), 'utf8'), line + '\n'); assert.ok(!existsSync(join(dir, id + '.result.json')));
  rmSync(block, { recursive: true }); let seen;
  const second = await serve(t, { CRAWL_JOBS_DIR: dir }, async (_b, _p, { journal }) => { seen = journal.lines.length; return { status: 'ok' }; });
  assert.equal((await second.ended(id)).status, 'finished'); assert.equal(seen, 1);
});

test('stopped is null when every page was tried, although menu links were skipped for the limit; the same after a cut', async t => {
  const web = http.createServer((req, res) => {
    if (req.url === '/robots.txt') return res.end('');
    if (['/p3', '/p4'].includes(req.url)) { res.writeHead(302, { location: `http://localhost:${web.address().port}/away` }); return res.end(); }
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<title>Page</title><p>${'Some words. '.repeat(30)}</p>${[0, 1, 2, 3, 4].map(i => `<a href="/p${i}">p</a>`).join('')}`);
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1,localhost' });
  for (const [max_pages, stopped] of [[6, null], [3, 'max_pages']]) {
    const body = { start_urls: [base + '/'], mode: 'crawl', max_pages, concurrency: 1 };
    const plain = await runCrawl(body, policy); assert.equal(plain.stats.stopped, stopped);
    if (!stopped) assert.ok(plain.stats.links_not_followed.limit > 0, 'the case needs links skipped for the limit');
    const whole = memoryJournal([]); await runCrawl(body, policy, { journal: whole });
    for (let n = 0; n <= whole.saved.length; n++) assert.equal((await runCrawl(body, policy, { journal: memoryJournal(whole.saved.slice(0, n)) })).stats.stopped, stopped, `max_pages=${max_pages} cut after ${n} lines`);
  }
});

test('sitemap mode: patterns apply before the page limit, a URL listed twice counts once, and stopped says if pages were left out', async t => {
  const listed = ['/about', '/help', '/item/1', '/item/1', '/item/1/', '/item/1#photos', '/item/1?utm_source=x', '/item/2', '/item/3'];
  const web = http.createServer((req, res) => {
    if (req.url === '/robots.txt') return res.end('');
    if (req.url === '/sitemap.xml') return res.end(`<urlset>${listed.map(p => `<loc>${base + p}</loc>`).join('')}</urlset>`);
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<title>Page</title><p>${'Some words. '.repeat(30)}</p>`);
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  for (const [max_pages, want, stopped] of [[2, 2, 'max_pages'], [3, 3, null], [10, 3, null]]) {
    const body = { start_urls: [base + '/'], mode: 'sitemap', include_patterns: [base + '/item/*'], max_pages };
    const whole = memoryJournal([]); const out = await runCrawl(body, policy, { journal: whole });
    assert.deepEqual([out.records.length, out.stats.stopped], [want, stopped], `max_pages=${max_pages}`);
    const again = await runCrawl(body, policy, { journal: memoryJournal(whole.saved) }); assert.equal(again.stats.stopped, stopped, 'after a restart');
  }
});

test('links left out for the page limit: a 2.5.1 journal still reports max_pages, and a journal names at most max_pages + 1000 of them', async t => {
  let served = 0;   // every page has links of its own
  const web = http.createServer((req, res) => {
    if (req.url === '/robots.txt') return res.end('');
    served++; res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<title>Page</title><p>${'Some words. '.repeat(30)}</p>${Array.from({ length: 700 }, (_, i) => `<a href="/${served}/x${i}">p</a>`).join('')}`);
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const body = { start_urls: [base + '/'], mode: 'crawl', max_pages: 4, max_depth: 3, concurrency: 1 };
  const whole = memoryJournal([]); assert.equal((await runCrawl(body, policy, { journal: whole })).stats.stopped, 'max_pages');
  assert.equal(whole.saved.flatMap(l => l.cut ?? []).length, 1004);
  const old = whole.saved.map(({ cut, ...line }) => line);
  assert.equal((await runCrawl(body, policy, { journal: memoryJournal(old) })).stats.stopped, 'max_pages');
});

test('a 2.5.1 job that restarts twice after the upgrade still reports max_pages; duplicate pages keep to the journal limit', async t => {
  const links = { '/': Array.from({ length: 9 }, (_, i) => `/p${i}`), '/cars': Array.from({ length: 9 }, (_, i) => `/car${i}`) };
  let served = 0;
  const web = http.createServer((req, res) => {
    if (req.url === '/robots.txt') return res.end('');
    served++; const car = req.url.startsWith('/car') ? '<script type="application/ld+json">{"@type":"Car","name":"2020 Honda Civic","vehicleIdentificationNumber":"2HGFC2F59LH000001","offers":{"price":"15000"}}</script>' : '';
    const own = car ? Array.from({ length: 700 }, (_, i) => `/car/${served}/x${i}`) : ['/p1', '/p0'];
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end(`<title>Page</title>${car}<p>${'Some words. '.repeat(30)}</p>${(links[req.url] ?? own).map(u => `<a href="${u}">p</a>`).join('')}`);
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const body = { start_urls: [base + '/'], mode: 'crawl', max_pages: 3, max_depth: 3, concurrency: 1 };
  let journal = memoryJournal([]); await runCrawl(body, policy, { journal });
  const old = journal.saved.slice(0, 2).map(({ cut, ...line }) => line);
  journal = memoryJournal(old); assert.equal((await runCrawl(body, policy, { journal })).stats.stopped, 'max_pages');
  assert.ok(journal.saved.length > 3); assert.equal((await runCrawl(body, policy, { journal: memoryJournal(journal.saved.slice(0, 3)) })).stats.stopped, 'max_pages');

  const cars = memoryJournal([]);
  const out = await runCrawl({ start_urls: [base + '/cars'], mode: 'crawl', profile: 'vehicle', max_pages: 10, max_depth: 3, concurrency: 1 }, policy, { journal: cars });
  assert.ok(out.stats.duplicates > 3, 'the case needs duplicates'); assert.equal(cars.saved.flatMap(l => l.cut ?? []).length, 1010);
});

test('of start URLs that are one page, the first is fetched', async t => {
  const { base, hits } = await doubledSite(t); const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const out = await runCrawl({ start_urls: [base + '/a', base + '/a?utm_source=x'], mode: 'page' }, policy);
  assert.equal(hits['/a'], 1); assert.equal(hits['/a?utm_source=x'], undefined); assert.equal(out.stats.pages_fetched, 1);
});

test('duplicates that repeat one menu do not crowd a left-out page from the journal: same stopped after a cut at any line', async t => {
  for (const extra of [true, false]) {
    const menu = Array.from({ length: 49 }, (_, i) => `/v${i}`);
    const web = http.createServer((req, res) => {
      if (req.url === '/robots.txt') return res.end('');
      const links = req.url === '/v0' ? [] : req.url === '/v30' && extra ? [...menu, '/extra'] : menu;   // the listing itself has no menu
      const car = req.url === '/' ? '' : '<script type="application/ld+json">{"@type":"Car","name":"2020 Honda Civic","vehicleIdentificationNumber":"2HGFC2F59LH000001","offers":{"price":"15000"}}</script>';
      res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<title>Page</title>${car}<p>${'Some words. '.repeat(30)}</p>${links.map(u => `<a href="${u}">p</a>`).join('')}`);
    }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
    const base = `http://127.0.0.1:${web.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
    const body = { start_urls: [base + '/'], mode: 'crawl', profile: 'vehicle', max_pages: 50, max_depth: 3, concurrency: 1 };
    const want = extra ? 'max_pages' : null; const whole = memoryJournal([]);
    assert.equal((await runCrawl(body, policy, { journal: whole })).stats.stopped, want);
    const cut = whole.saved.flatMap(l => l.cut ?? []); assert.equal(new Set(cut).size, cut.length, 'each name is saved once');
    for (let n = 1; n <= whole.saved.length; n += 5) assert.equal((await runCrawl(body, policy, { journal: memoryJournal(whole.saved.slice(0, n)) })).stats.stopped, want, `cut after ${n} lines`);
    assert.equal((await runCrawl(body, policy, { journal: memoryJournal(whole.saved) })).stats.stopped, want, 'cut after the last line');
    // The listing's own line was still being written at the stop, so its duplicates are fetched again.
    const lost = whole.saved.filter(l => l.key !== base + '/v0');
    assert.equal((await runCrawl(body, policy, { journal: memoryJournal(lost) })).stats.stopped, want, 'without the line of the listing');
  }
});

test('pages that finish while an earlier line is being written do not save the menu again, and a page left out later is still named', async t => {
  const menu = Array.from({ length: 300 }, (_, i) => `/v${i}`);
  const web = http.createServer((req, res) => {
    if (req.url === '/robots.txt') return res.end('');
    const body = `<title>Page</title><p>${'Some words. '.repeat(30)}</p>${(req.url === '/v280' ? [...menu, '/extra'] : menu).map(u => `<a href="${u}">p</a>`).join('')}`;
    setTimeout(() => { res.writeHead(200, { 'content-type': 'text/html' }); res.end(body); }, 10);
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const body = { start_urls: [base + '/'], mode: 'crawl', max_pages: 300, max_depth: 3, concurrency: 5 };
  const slow = memoryJournal([]); const { append } = slow; let last = Promise.resolve();   // one write at a time, 25 ms each, like a slow disk
  slow.append = line => (last = last.then(() => new Promise(r => setTimeout(r, 25))).then(() => append(line)));
  assert.equal((await runCrawl(body, policy, { journal: slow })).stats.stopped, 'max_pages');
  const cut = slow.saved.flatMap(l => l.cut ?? []); assert.equal(new Set(cut).size, cut.length, 'each name is saved once'); assert.ok(cut.includes(base + '/extra'));
  assert.equal((await runCrawl(body, policy, { journal: memoryJournal(slow.saved) })).stats.stopped, 'max_pages');
});

test('a damaged journal line loses no page, although later lines leave out the links it held', async t => {
  const web = http.createServer((req, res) => {
    if (req.url === '/robots.txt') return res.end('');
    res.writeHead(200, { 'content-type': 'text/html' }); res.end(`<title>Page</title><p>${'Some words. '.repeat(30)}</p>${['/a', '/b', '/c'].map(u => `<a href="${u}">p</a>`).join('')}`);
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const base = `http://127.0.0.1:${web.address().port}`; const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' });
  const body = { start_urls: [base + '/'], mode: 'crawl', max_pages: 20, max_depth: 2, concurrency: 2 }; const fx = [['add', 'run', 'pages', 1]];
  // /b finished while the start page was still being stored, so its line holds the links that both pages have.
  const lines = [{ seeds: [base + '/'], cut: [], fx: [], t: 1, r: 0 }, { key: base + '/b', fx, links: ['/a', '/b', '/c'].map(u => [base + u, 1]), t: 2, r: 1 }, { key: base, fx, links: [], t: 3, r: 2 }];
  for (const damage of [l => l, l => ({ ...l, links: 'x' }), () => null]) {
    const journal = memoryJournal([lines[0], damage(lines[1]), lines[2]]); const out = await runCrawl(body, policy, { journal });
    assert.deepEqual([out.stats.pages_fetched, out.records.length, out.stats.stopped], [4, damage(lines[1]) === lines[1] ? 2 : 4, null]);
    assert.deepEqual(new Set(usableLines(journal.saved).slice(1).map(l => l.key)), new Set(['', '/a', '/b', '/c'].map(u => base + u)));
  }
});

test('a job that got on at every start is not taken for stuck when an early journal line is damaged; a stuck one still is', async t => {
  const dir = tempDir(t); const ID = c => c.repeat(48);
  const seeds = { seeds: ['http://a.test/'], cut: [], fx: [], t: 1, r: 0 }; const page = p => ({ key: 'http://a.test' + p, fx: [], links: [], t: 1, r: 1 });
  const S = n => ({ start: `2026-12-01T00:00:0${n}.000Z` }); const early = [S(1), S(2), S(3)]; const late = [page('/b'), page('/c'), S(4)];
  const put = (id, lines) => { writeFileSync(join(dir, id + '.job.json'), JSON.stringify({ job_id: id, crawl_id: 'c', client_id: clientIdFromToken(TOKEN), created_at: new Date().toISOString(), request: OK })); writeFileSync(join(dir, id + '.journal'), lines.map(l => (typeof l === 'string' ? l : JSON.stringify(l)) + '\n').join('')); };
  put(ID('a'), [...early, '{"see', page(''), ...late]);
  put(ID('b'), [...early, seeds, '{"key', ...late]);
  put(ID('c'), [...early, seeds, { ...page(''), links: [5] }, ...late]);   // whole JSON, damaged content: found by the crawl
  put(ID('d'), [S(1), seeds, page(''), { ...S(2), stuck: 0 }, { ...S(3), stuck: 1 }, { ...S(4), stuck: 2 }, '{"key']);
  const ran = {}; const crawl = async (_b, _p, { journal }) => {
    await journal.replace(usableLines(journal.lines)); const id = 'abcd'[Object.keys(ran).length]; ran[id] = readFileSync(join(dir, ID(id) + '.journal'), 'utf8'); return { status: 'ok' };
  };
  const { ended } = await serve(t, { CRAWL_JOBS_DIR: dir }, crawl);
  for (const id of ['a', 'b', 'c']) { const j = await ended(ID(id)); assert.deepEqual([j.status, j.restarts], ['finished', 4], id); }
  assert.equal((await ended(ID('d'))).error, 'restart_limit');
  // The server stops again before a page is finished: the file each run left behind must not look stuck either.
  const dir2 = tempDir(t); for (const id of ['a', 'b', 'c']) { writeFileSync(join(dir2, ID(id) + '.job.json'), readFileSync(join(dir, ID(id) + '.job.json'))); writeFileSync(join(dir2, ID(id) + '.journal'), ran[id]); }
  const again = await serve(t, { CRAWL_JOBS_DIR: dir2 }, async () => ({ status: 'ok' }));
  for (const id of ['a', 'b', 'c']) assert.equal((await again.ended(ID(id))).status, 'finished', id);
});

// A site as { path: [links] }. `slow` paths answer late, so a page can be found by a longer path before the short one is known.
async function graphSite(t, links, slow = {}, { refuse = [], broken = [], away = [] } = {}) {
  const hits = {};
  const web = http.createServer((req, res) => {
    const p = req.url; hits[p] = (hits[p] || 0) + 1;
    if (p === '/robots.txt') return res.end(refuse.length ? `User-agent: *\n${refuse.map(r => `Disallow: ${r}$`).join('\n')}\n` : '');
    setTimeout(() => {
      if (away.includes(p) && req.headers.host.startsWith('127.')) { res.writeHead(302, { location: `http://localhost:${web.address().port}/away` }); return res.end(); }
      if (broken.includes(p) && !req.headers['x-render']) { res.writeHead(500); return res.end('no'); }
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<title>Page</title><p>${'Some words. '.repeat(30)}</p>${(links[p] ?? []).map(l => `<a href="${l}">p</a>`).join('')}`);
    }, slow[p] ?? 0);
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const firecrawlFetcher = async (_u, init) => { const { url } = JSON.parse(init.body); return Response.json({ success: true, data: { rawHtml: await (await fetch(url, { headers: { 'x-render': '1' } })).text(), metadata: { url, statusCode: 200 } } }); };
  return { base: `http://127.0.0.1:${web.address().port}`, hits, firecrawlFetcher };
}
const pathsOf = out => out.records.map(r => new URL(r.url).pathname).sort();
const localPolicy = (env = {}) => crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1,localhost', ...env });

test('a page found first by a longer path still has its links followed up to max_depth', async t => {
  const links = { '/': ['/x', '/y'], '/x': ['/m'], '/y': ['/n'], '/n': ['/m'], '/m': ['/z'], '/z': ['/too-deep'] };
  const all = ['/', '/m', '/n', '/x', '/y', '/z']; const withFirecrawl = { FIRECRAWL_URL: 'http://127.0.0.1:1', FIRECRAWL_API_KEY: 'fc-test-key' };
  for (const [name, render, broken, env] of [['plain', 'never', [], {}], ['rendered', 'always', [], withFirecrawl], ['recovered', 'auto', ['/', '/x'], withFirecrawl]]) {
    const s = await graphSite(t, links, { '/x': 400 }, { broken });
    const body = { start_urls: [s.base + '/'], mode: 'crawl', max_depth: 3, concurrency: 3, render }; const opts = { firecrawlFetcher: s.firecrawlFetcher };
    const out = await runCrawl(body, localPolicy(env), opts);
    assert.deepEqual(pathsOf(out), all, name); assert.equal(out.stats.stopped, null, name);
    if (name === 'plain') for (const p of all) assert.equal(s.hits[p], 1, `${p} is fetched once`);
    const whole = memoryJournal([]); assert.deepEqual(pathsOf(await runCrawl(body, localPolicy(env), { ...opts, journal: whole })), all, name);
    for (let n = 1; n <= whole.saved.length; n++) assert.deepEqual(pathsOf(await runCrawl(body, localPolicy(env), { ...opts, journal: memoryJournal(whole.saved.slice(0, n)) })), all, `${name}, cut after ${n} lines`);
  }
});

test('a page waits only for pages two levels up, and never holds up the crawl', async t => {
  // /slow is one click away, and slow enough for a busy machine too. The pages two clicks away do not wait for it; /c0, three clicks away, does.
  const links = { '/': ['/slow', '/a'], '/a': ['/b0', '/b1', '/b2'], '/b0': ['/c0'] }; const order = [];
  const s = await graphSite(t, links, { '/slow': 5000 }); const journal = memoryJournal([]); const add = journal.append;
  journal.append = l => { order.push(new URL(l.key ?? s.base).pathname); return add(l); };
  const out = await runCrawl({ start_urls: [s.base + '/'], mode: 'crawl', max_depth: 3, concurrency: 2 }, localPolicy(), { journal });
  assert.equal(out.stats.pages_fetched, 7);
  assert.ok(['/b0', '/b1', '/b2'].every(p => order.indexOf(p) < order.indexOf('/slow')), order.join()); assert.ok(order.indexOf('/slow') < order.indexOf('/c0'), order.join());
  // Pages that end without a handler (robots.txt, a redirect to another host) or fail for good do not block deeper pages.
  const odd = await graphSite(t, { '/': ['/no', '/away', '/bad', '/a'], '/a': ['/b'], '/b': ['/c'] }, { '/away': 200, '/bad': 200 }, { refuse: ['/no'], away: ['/away'], broken: ['/bad'] });
  for (const max_pages of [50, 6]) for (const start of [['/'], ['/no', '/away', '/']]) {
    const got = await runCrawl({ start_urls: start.map(p => odd.base + p), mode: 'crawl', max_depth: 3, max_pages, concurrency: 2, render: 'never' }, { ...localPolicy(), maxSeconds: 20 });
    assert.deepEqual(pathsOf(got), ['/', '/a', '/b', '/c'], JSON.stringify([start, max_pages, got.stats])); assert.notEqual(got.stats.stopped, 'time_budget');
  }
});

test('a render that ends after its page ran out of time is not counted a second time', async t => {
  const s = await graphSite(t, { '/': ['/a', '/b'] }); let slow = 0;
  const firecrawlFetcher = async (u, init) => { if (JSON.parse(init.body).url.endsWith('/a') && !slow++) await new Promise(r => setTimeout(r, 7000)); return s.firecrawlFetcher(u, init); };
  const policy = { ...localPolicy({ FIRECRAWL_URL: 'http://127.0.0.1:1', FIRECRAWL_API_KEY: 'fc-test-key', FIRECRAWL_TIMEOUT_MS: '5000' }), handlerSecs: 1 };
  // /b keeps the crawl going until the late render of /a has ended.
  const slowB = async (u, init) => { if (JSON.parse(init.body).url.endsWith('/b')) await new Promise(r => setTimeout(r, 5500)); return firecrawlFetcher(u, init); };
  const out = await runCrawl({ start_urls: [s.base + '/'], mode: 'crawl', max_depth: 1, concurrency: 1, render: 'always' }, policy, { firecrawlFetcher: slowB, journal: memoryJournal([]) });
  assert.equal(slow, 2, 'the page was tried again'); assert.equal(out.stats.pages_fetched, 3); assert.deepEqual(pathsOf(out), ['/', '/a', '/b']);
});

test('a link that redirects to another host gives its room to a link the page limit left out, also after a restart', async t => {
  const s = await graphSite(t, { '/': ['/away', '/a', '/b', '/c'], '/a': ['/d'] }, {}, { away: ['/away'] });
  for (const [max_pages, stopped] of [[2, 'max_pages'], [3, 'max_pages'], [4, 'max_pages'], [5, null]]) for (const concurrency of [1, 3]) {
    const body = { start_urls: [s.base + '/'], mode: 'crawl', max_depth: 2, max_pages, concurrency };
    const check = (out, when) => assert.deepEqual([new Set(pathsOf(out)).size, out.records.length, out.stats.pages_fetched, out.stats.stopped], [max_pages, max_pages, max_pages, stopped], `max_pages=${max_pages} ${when}: ${pathsOf(out)}`);
    check(await runCrawl(body, localPolicy()), 'plain');
    const whole = memoryJournal([]); check(await runCrawl(body, localPolicy(), { journal: whole }), 'journal');
    for (let n = 1; n <= whole.saved.length; n++) check(await runCrawl(body, localPolicy(), { journal: memoryJournal(whole.saved.slice(0, n)) }), `cut after ${n} lines`);
  }
});

test('a link that gets the room of another keeps its exact address and its smallest depth after a restart, and is checked first', async t => {
  const s = await graphSite(t, { '/': ['/away1', '/away2', '/b/?z=1&a=2'], '/b/?z=1&a=2': ['/deep'] }, {}, { away: ['/away1', '/away2'] });
  const body = { start_urls: [s.base + '/'], mode: 'crawl', max_depth: 1, max_pages: 3, concurrency: 1 }; const whole = memoryJournal([]);
  assert.deepEqual(pathsOf(await runCrawl(body, localPolicy(), { journal: whole })), ['/', '/b/']);
  const run = async (lines, policy = localPolicy()) => { for (const k in s.hits) delete s.hits[k]; const out = await runCrawl(body, policy, { journal: memoryJournal(lines) }); assert.ok(!s.hits['/deep'] && !s.hits['/b?a=2&z=1'], JSON.stringify(s.hits)); return out; };
  for (let n = 1; n <= whole.saved.length; n++) assert.deepEqual(pathsOf(await run(whole.saved.slice(0, n))), ['/', '/b/'], `cut after ${n} lines`);
  // The same link left out twice: the smaller depth counts, whichever line comes first.
  const [seeds, start] = whole.saved; const deeper = { ...start, key: s.base + '/x', fx: [], links: [], cut: [], room: start.room.map(([u]) => [u, 3]) };
  for (const lines of [[seeds, start, deeper], [seeds, deeper, start]]) {
    const journal = memoryJournal(lines); await runCrawl({ ...body, max_pages: 4 }, localPolicy(), { journal });
    assert.deepEqual(journal.saved.filter(l => l.skipped).flatMap(l => l.links).map(l => l[1]), [1]);
  }
  // Left-out addresses are checked again like all others. One that is refused now is not contacted; the report says pages were left out.
  const host = `http://localhost:${new URL(s.base).port}`; const moved = [seeds, { ...start, cut: start.cut.map(u => u.replace(s.base, host)), room: start.room.map(([u, d]) => [u.replace(s.base, host), d]) }];
  const only = await run(moved, crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' })); assert.deepEqual([pathsOf(only), only.stats.stopped, Object.keys(s.hits).some(p => p.startsWith('/b'))], [['/'], 'max_pages', false]);
  // A journal by 2.5.7 holds no addresses of left-out links: they stay left out, and the report says so.
  const old = await run([seeds, start].map(({ room, ...l }) => l)); assert.deepEqual([pathsOf(old), old.stats.stopped], [['/'], 'max_pages']);
});

test('a redirect from one start host to another is still followed on pages that Firecrawl fetched', async t => {
  const web = http.createServer((req, res) => {
    if (req.url === '/robots.txt') return res.end('');
    if (req.headers.host.startsWith('127.')) { res.writeHead(301, { location: www + req.url }); return res.end(); }
    res.setHeader('content-type', 'text/html'); res.end(`<title>Page</title><p>${'Some words. '.repeat(30)}</p>${['/a', '/b'].map(p => `<a href="${apex + p}">p</a>`).join('')}`);
  }).listen(0, '127.0.0.1'); await once(web, 'listening'); t.after(() => { web.closeAllConnections(); web.close(); });
  const apex = `http://127.0.0.1:${web.address().port}`; const www = apex.replace('127.0.0.1', 'localhost');
  const firecrawlFetcher = async (_u, init) => { const r = await fetch(JSON.parse(init.body).url); return Response.json({ success: true, data: { rawHtml: await r.text(), metadata: { url: r.url, statusCode: 200 } } }); };
  const policy = localPolicy({ FIRECRAWL_URL: 'http://127.0.0.1:1', FIRECRAWL_API_KEY: 'fc-test-key' }); const whole = memoryJournal([]);
  const body = { start_urls: [apex + '/', www + '/'], mode: 'crawl', max_depth: 2, max_pages: 10, render: 'always' };
  const check = (out, when) => { for (const p of ['/a', '/b']) assert.ok(pathsOf(out).includes(p), `${p} ${when}`); };
  check(await runCrawl(body, policy, { firecrawlFetcher, journal: whole }), 'at first');
  for (let n = 1; n <= whole.saved.length; n++) check(await runCrawl(body, policy, { firecrawlFetcher, journal: memoryJournal(whole.saved.slice(0, n)) }), `after a cut at ${n}`);
});

test('a page with two journal lines counts as one finished page', async t => {
  const line = { key: 'http://a.test', skipped: true, fx: [], links: [], t: 1, r: 1 }; let go; const gate = new Promise(r => { go = r; });
  const crawl = async (_b, _p, { journal }) => { for (const l of [{ seeds: ['http://a.test/'], cut: [], fx: [], t: 0, r: 0 }, line, { ...line, links: [['http://a.test/b', 1]] }, { ...line, key: 'http://a.test/b' }]) await journal.append(l); await gate; return { status: 'ok' }; };
  const { base, ended } = await serve(t, { CRAWL_JOBS_DIR: tempDir(t) }, crawl);
  const { job_id: id } = await (await fetch(base + '/v1/jobs', { method: 'POST', headers: auth(), body: JSON.stringify(OK) })).json();
  const progress = await until('the lines', async () => { const j = await (await fetch(`${base}/v1/jobs/${id}`, { headers: auth() })).json(); await delay(200); return j.progress?.pages_done >= 2 && j.progress; });
  assert.equal(progress.pages_done, 2); go(); assert.equal((await ended(id)).status, 'finished');
});
