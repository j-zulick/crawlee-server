// A crawl can end at any moment: the server stops, its process is killed, its answer is due, or its caller leaves. Here each of
// these meets each stage of a crawl. Always: a caller that waits gets a complete answer that names its start page, the server
// itself goes on answering, asks nobody for anything more, and has its place free for the next crawl. Offline.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { createServer } from '../src/server.mjs';
import { runCrawl, crawlPolicy } from '../src/crawl.mjs';

const TOKEN = 'stop-anywhere-token-0123456789'; const auth = { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' };
const ok = `<html><head><title>ok</title></head><body><p>${'word '.repeat(300)}</p></body></html>`;
const linux = process.platform === 'linux'; const exe = process.env.CRAWL_BROWSER_EXECUTABLE;
const haveBrowser = await chromium.launch({ headless: true, ...(exe ? { executablePath: exe } : {}) }).then(b => b.close().then(() => true), () => false);
if (process.env.CRAWL_BROWSER_REQUIRED === '1') assert.ok(haveBrowser, 'Chromium is required here');
const until = async (check, what, ms = 20_000) => { for (const end = Date.now() + ms; !(await check());) { assert.ok(Date.now() < end, what); await delay(30); } };
const listen = async (t, handler) => { const srv = http.createServer(handler).listen(0, '127.0.0.1'); await once(srv, 'listening'); t.after(() => { srv.closeAllConnections(); srv.close(); }); return `http://127.0.0.1:${srv.address().port}`; };
const statOf = pid => { try { return { cmd: readFileSync(`/proc/${pid}/cmdline`, 'utf8'), ppid: Number(/\) \S (\d+)/.exec(readFileSync(`/proc/${pid}/stat`, 'utf8'))[1]) }; } catch { return { cmd: '', ppid: 0 }; } };

// A site and a Firecrawl that never answer the requests in `silent`. `asked` has every request to either.
async function world(t, silent, extra = {}) {
  const asked = []; const is = (list, x) => list.some(s => x.startsWith(s));
  const base = await listen(t, (q, r) => { asked.push(q.url); if (is(silent, q.url)) return; if (/^\/(robots|sitemap)/.test(q.url)) { r.statusCode = 404; return r.end(); } r.setHeader('content-type', 'text/html'); r.end(ok); });
  const fc = await listen(t, (q, r) => { asked.push('fc' + q.url); q.resume(); if (is(silent, 'fc' + q.url)) return; r.statusCode = 500; r.end(); });
  const srv = createServer({ env: { ...(haveBrowser && { CRAWL_BROWSER: 'true', ...(exe && { CRAWL_BROWSER_EXECUTABLE: exe }) }), CRAWL_TOKEN: TOKEN, CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_STALL_SECONDS: '8', FIRECRAWL_URL: fc, ...extra } }).listen(0, '127.0.0.1');
  await once(srv, 'listening'); t.after(() => { srv.closeAllConnections(); srv.close(); }); const url = `http://127.0.0.1:${srv.address().port}`;
  const crawl = async (body, signal) => { const r = await fetch(url + '/v1/crawl', { method: 'POST', headers: auth, body: JSON.stringify(body), signal }); return { code: r.status, ...(await r.json()) }; };
  return { base, asked, srv, url, silent, crawl, health: async () => (await fetch(url + '/healthz')).json() };
}
const named = out => ['records', 'failures', 'refused', 'not_tried'].flatMap(k => out[k].map(x => x.url));

const stages = {
  'while a sitemap is read': { silent: ['/sitemap'], body: { mode: 'sitemap', render: 'never' } },
  'while Firecrawl maps the site': { silent: ['fc/v2/map'], body: { mode: 'map' } },
  'while robots.txt is read': { silent: ['/robots'], body: { mode: 'page', render: 'never' } },
  'while a page is fetched': { silent: ['/start'], body: { mode: 'page', render: 'never' } },
  'while Firecrawl renders a page': { silent: ['fc/v2/scrape'], body: { mode: 'page', render: 'always' } },
  ...(haveBrowser && {
    'while a sitemap is read for the browser': { silent: ['/sitemap'], body: { mode: 'sitemap', render: 'browser' } },
    'while the browser loads a page': { silent: ['/start'], body: { mode: 'page', render: 'browser' } },
  }),
};
const page = async t => (await listen(t, (_q, r) => { r.setHeader('content-type', 'text/html'); r.end(ok); })) + '/next';
async function begin(t, { silent, body }, extra) {
  const w = await world(t, silent, extra); const start = w.base + '/start/?b=2&a=1'; const from = Date.now(); const left = new AbortController();
  const answer = w.crawl({ ...body, answer_seconds: 20, start_urls: [start] }, left.signal); answer.catch(() => {});
  await until(() => w.asked.some(x => x.startsWith(silent[0])), 'the crawl got to this stage');
  const settled = async () => {
    await until(async () => (await w.health()).running === 0, 'the place is free', 8000); const n = w.asked.length; await delay(1500);
    assert.deepEqual(w.asked.slice(n), [], 'nobody is asked for anything after the end');
    assert.equal((await w.crawl({ mode: 'page', render: 'never', start_urls: [await page(t)] })).status, 'ok', 'the next crawl works');
  };
  return { ...w, start, from, left, answer, settled };
}
const whole = (out, start) => {
  assert.equal(out.code, 200); assert.ok(!('error' in out)); assert.notEqual(out.status, 'ok');
  assert.ok(named(out).includes(start), `the start page is not named as it was sent: ${JSON.stringify(named(out))}`);
};

describe('a crawl that ends', { concurrency: 4 }, () => {
  for (const [stage, how] of Object.entries(stages)) {
    test(`${stage}, because the server stops`, async t => {
      const w = await begin(t, how); const n = w.asked.length; const stopped = w.srv.stop();
      assert.equal(await Promise.race([w.answer.then(() => 'answered'), stopped.then(() => 'stopped')]), 'answered'); await stopped;
      const out = await w.answer; whole(out, w.start); assert.equal(out.stats.stopped, 'server_stopping'); assert.deepEqual(w.asked.slice(n), []);
    });
    test(`${stage}, because its answer is due`, async t => {
      const w = await begin(t, how); const out = await w.answer; assert.ok(Date.now() - w.from < 20_000, `${Date.now() - w.from} ms`);
      assert.equal(out.code, 200); assert.ok(!('error' in out)); assert.ok(named(out).length); assert.notEqual(out.status, 'ok'); await w.settled();
    });
    test(`${stage}, because its caller leaves`, async t => {
      const w = await begin(t, how); w.left.abort(); await assert.rejects(w.answer); await w.settled();
    });
  }
});

// One after the other: every crawl process this test process has is then the one to be killed.
describe('a crawl whose process is killed', { skip: !linux && 'reads /proc' }, () => {
  // Chromium keeps its profile in the crawl's own directory for temporary files.
  const browsers = () => readdirSync('/proc').some(p => /^\d+$/.test(p) && statOf(p).cmd.split('\0').some(a => /^--user-data-dir=.*crawl-/.test(a)));
  const mine = () => readdirSync('/proc').filter(p => /^\d+$/.test(p) && statOf(p).ppid === process.pid && statOf(p).cmd.includes('crawl-child.mjs')).map(Number);
  for (const [stage, how] of Object.entries(stages)) test(stage, async t => {
    const w = await begin(t, how); const pids = mine(); assert.equal(pids.length, 1); process.kill(pids[0], 'SIGKILL');
    whole(await w.answer, w.start); assert.ok(Date.now() - w.from < 20_000, `${Date.now() - w.from} ms`); await w.settled();
  });

  // SIGSTOP: a process that hangs without a word. It is found out by its silence, or by the time the answer is due.
  for (const render of ['never', ...(haveBrowser ? ['browser'] : [])]) test(`frozen until the answer is due, render ${render}`, async t => {
    const w = await begin(t, { silent: ['/start'], body: { mode: 'page', render } }, { CRAWL_STALL_SECONDS: '60' }); process.kill(mine()[0], 'SIGSTOP');
    whole(await w.answer, w.start); assert.ok(Date.now() - w.from < 20_000, `${Date.now() - w.from} ms`); await w.settled();
  });

  for (const render of ['never', ...(haveBrowser ? ['browser'] : [])]) test(`the pages read before are kept, render ${render}`, async t => {
    const w = await world(t, ['/hang']); const answer = w.crawl({ mode: 'page', render, concurrency: 1, answer_seconds: 20, start_urls: [w.base + '/1', w.base + '/hang'] });
    await until(() => w.asked.includes('/hang'), 'the second page is being read'); await w.srv.stop(); const out = await answer;
    assert.deepEqual([out.code, out.status, out.records?.map(x => x.url), out.failures], [200, 'partial', [w.base + '/1'], [{ url: w.base + '/hang', error: 'not_finished' }]]);
    await until(() => !mine().length, 'its process is gone'); await until(() => !browsers(), 'no browser stays');
  });

  // Killed, not stopped: a new process reads what is left. The page that was being read when it was killed is tried again.
  for (const render of ['never', ...(haveBrowser ? ['browser'] : [])]) test(`killed after its first page, render ${render}`, async t => {
    const w = await world(t, ['/hang']); const answer = w.crawl({ mode: 'page', render, concurrency: 1, answer_seconds: 40, start_urls: [w.base + '/1', w.base + '/hang'] });
    await until(() => w.asked.includes('/hang'), 'the second page is being read'); w.silent.length = 0; process.kill(mine()[0], 'SIGKILL'); const out = await answer;
    assert.deepEqual([out.code, out.status, out.records?.map(x => x.url), w.asked.filter(x => x === '/1').length], [200, 'ok', [w.base + '/1', w.base + '/hang'], 1]);
    if (render === 'browser') assert.match(out.browser.user_agent, /Chrome/);
    await until(() => !mine().length, 'its process is gone'); await until(() => !browsers(), 'no browser stays');
  });

  for (const render of ['never', ...(haveBrowser ? ['browser'] : [])]) test(`killed before its first page, it gets one more try, render ${render}`, async t => {
    const w = await world(t, ['/sitemap']); const answer = w.crawl({ mode: 'sitemap', render, answer_seconds: 40, start_urls: [w.base + '/1'] });
    await until(() => w.asked.includes('/sitemap.xml'), 'the sitemap is asked for'); w.silent.length = 0; process.kill(mine()[0], 'SIGKILL'); const out = await answer;
    assert.deepEqual([out.code, out.records?.map(x => x.url), out.not_tried], [200, [w.base + '/1'], []]);
  });

  test('a stopped browser crawl names the links that were waiting, and the browser that read its pages', { skip: !haveBrowser && 'no Chromium' }, async t => {
    const base = await listen(t, (q, r) => { if (q.url === '/hang') return; if (/^\/(robots|sitemap)/.test(q.url)) { r.statusCode = 404; return r.end(); } r.setHeader('content-type', 'text/html'); r.end(ok + (q.url === '/' ? '<a href="/hang">x</a><a href="/Two/?b=2">x</a><a href="/three">x</a>' : '')); });
    const w = await world(t, []); const answer = w.crawl({ mode: 'crawl', render: 'browser', concurrency: 1, answer_seconds: 60, start_urls: [base + '/'] }); let out; answer.then(o => { out = o; });
    await delay(300); await until(() => mine().length && browsers(), 'the browser runs'); await delay(4000); assert.ok(!out); await w.srv.stop(); out = await answer;
    assert.deepEqual([out.code, out.status, out.records[0]?.url], [200, 'partial', base + '/']); assert.match(out.browser.user_agent, /Chrome/);
    const all = named(out); for (const p of ['/', '/hang', '/Two/?b=2', '/three']) assert.ok(all.includes(base + p), `${p} in ${all}`);
  });

  test('its process does not get what the server alone needs to know', async t => {
    process.env.CRAWL_TOKEN_FILE = '/nowhere/token'; process.env.FIRECRAWL_API_KEY = 'made-up'; t.after(() => { delete process.env.CRAWL_TOKEN_FILE; delete process.env.FIRECRAWL_API_KEY; });
    const w = await begin(t, stages['while a page is fetched']); const env = readFileSync(`/proc/${mine()[0]}/environ`, 'utf8'); w.left.abort();
    assert.ok(env.includes('PATH=')); assert.deepEqual(env.split('\0').map(v => v.split('=')[0]).filter(k => /TOKEN|KEY|SECRET|PASSWORD/i.test(k)), []);
  });
});

// A caller waits in line meanwhile: its place comes free at the stop, and the job must not be taken for failed then.
for (const render of ['never', ...(haveBrowser ? ['browser'] : [])]) test(`a job goes on after a stop with a caller in line, render ${render}`, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'stop-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const w = await world(t, ['/slow'], { CRAWL_JOBS_DIR: dir });
  const { job_id } = await (await fetch(w.url + '/v1/jobs', { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'page', render, concurrency: 1, start_urls: [w.base + '/1', w.base + '/slow'] }) })).json();
  await until(() => w.asked.includes('/slow'), 'the job reads its second page'); const waiting = w.crawl({ mode: 'page', render: 'never', start_urls: [w.base + '/2'] });
  await until(async () => (await w.health()).queued === 1, 'the caller is in line'); await w.srv.stop(); assert.equal((await waiting).code, 503); await delay(500);
  assert.deepEqual(readdirSync(dir).filter(f => f.endsWith('.result.json')), []);
  w.silent.length = 0; const again = await world(t, [], { CRAWL_JOBS_DIR: dir }); let view;
  await until(async () => { view = await (await fetch(`${again.url}/v1/jobs/${job_id}`, { headers: auth })).json(); return !['queued', 'running'].includes(view.status); }, 'the job is done', 40_000);
  assert.deepEqual([view.status, view.result?.records.map(x => x.url), w.asked.filter(x => x === '/1').length], ['finished', [w.base + '/1', w.base + '/slow'], 1]);
});

test('a job whose crawl fails while the server stops is not failed', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'stop-')); t.after(() => rmSync(dir, { recursive: true, force: true })); let begun; const logged = t.mock.method(console, 'error', () => {});
  const srv = createServer({ env: { CRAWL_TOKEN: TOKEN, CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_JOBS_DIR: dir }, crawl: (_b, _p, { signal }) => { begun = true; return new Promise((_, reject) => signal.addEventListener('abort', () => reject(Error('made up')))); } }).listen(0, '127.0.0.1');
  await once(srv, 'listening'); const r = await fetch(`http://127.0.0.1:${srv.address().port}/v1/jobs`, { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'page', start_urls: ['http://127.0.0.1/'] }) }); assert.equal(r.status, 202);
  await until(() => begun, 'the job runs'); await srv.stop(); await delay(300); assert.deepEqual(readdirSync(dir).filter(f => f.endsWith('.result.json')), []);
  assert.ok(logged.mock.calls.some(c => c.arguments[0] === 'job_error_while_stopping' && /made up/.test(c.arguments[2])), 'the error is in the log');
});

test('a search pattern that takes for ever ends its own crawl, not the server', async t => {
  let base; base = await listen(t, (q, r) => { if (q.url === '/robots.txt') { r.statusCode = 404; return r.end(); } r.setHeader('content-type', 'text/xml'); r.end(`<urlset><url><loc>${base}/${'a'.repeat(1500)}</loc></url></urlset>`); });
  const w = await world(t, []); let worst = 0; let on = true; let due = Date.now();
  const poll = (async () => { while (on) { const from = due; await w.health(); worst = Math.max(worst, Date.now() - from); due = Date.now() + 50; await delay(50); } })();
  const logged = t.mock.method(console, 'error'); const from = Date.now(); const out = await w.crawl({ mode: 'sitemap', answer_seconds: 40, include_patterns: ['**a**a**a**a**b'], start_urls: [base + '/'] }); on = false; await poll;
  whole(out, base + '/'); assert.equal(out.stats.stopped, 'stalled'); assert.ok(Date.now() - from < 30_000); assert.ok(worst < 1000, `/healthz took ${worst} ms`);
  assert.ok(out.limitations.some(l => /list of pages/.test(l)));
  assert.equal(logged.mock.calls.filter(c => c.arguments[0] === 'crawl_stopped').length, 1, 'it is not tried again, because it would hang again');
});

describe('the report of a crawl that was stopped', () => {
  test('is made also when Firecrawl was taken away after pages had met its limit', async () => {
    const line = { key: 'http://127.0.0.1/a', links: [], fx: [['add', 'firecrawl', 'budget_skips', 1]], t: 1, r: 1 };
    const out = await runCrawl({ mode: 'page', start_urls: ['http://127.0.0.1/a'] }, crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' }), { journal: { crawlId: 'x', lines: [{ seeds: ['http://127.0.0.1/a'], fx: [], t: 0, r: 0 }, line], replace: async () => {}, append: async () => {} }, report: { stopped: 'server_stopping', open: new Map() } });
    assert.ok(out.limitations.some(l => /1 page\(s\) were not rendered because the limit of renders per crawl was reached/.test(l)), out.limitations.join());
  });
  const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', FIRECRAWL_URL: 'http://127.0.0.1:1' });
  const fail = async () => assert.fail('nothing may be read for a report');
  for (const mode of ['page', 'crawl', 'sitemap', 'map']) test(`is made without reading anything, mode ${mode}`, async () => {
    const starts = ['http://127.0.0.1/A/?b=2&a=1', 'http://127.0.0.1/b/?utm_source=x'];
    const out = await runCrawl({ mode, start_urls: starts }, policy, { fetcher: fail, firecrawlFetcher: fail, journal: { crawlId: 'x', lines: [], replace: async () => {}, append: async () => {} }, report: { stopped: 'server_stopping', open: new Map() } });
    assert.deepEqual([out.status, out.not_tried, out.stats.stopped], ['failed', starts.map(url => ({ url, reason: 'server_stopping' })), 'server_stopping']);
  });
});

describe('not_tried has the addresses as they were given', { concurrency: 3 }, () => {
  const odd = ['/Dir/?b=2&a=1', '/x/', '/y?utm_source=q'];
  test('start pages beyond max_pages, and when the time is up', async t => {
    const w = await world(t, ['/hang'], { CRAWL_MAX_SECONDS: '3' }); const urls = odd.map(p => w.base + p);
    const limit = await w.crawl({ mode: 'page', render: 'never', max_pages: 1, start_urls: [w.base + '/1', ...urls] }); assert.deepEqual(limit.not_tried.map(p => p.url).sort(), [...urls].sort());
    const time = await w.crawl({ mode: 'page', render: 'never', concurrency: 1, answer_seconds: 25, start_urls: [w.base + '/hang', ...urls] }); assert.deepEqual(time.not_tried.map(p => p.url).sort(), [...urls].sort());
  });
  test('pages of a sitemap, also when the process was stopped', async t => {
    let base; const all = ['/hang', ...odd]; base = await listen(t, (q, r) => { if (q.url === '/hang') return; if (q.url === '/robots.txt') { r.statusCode = 404; return r.end(); } r.end(`<urlset>${all.map(p => `<url><loc>${(base + p).replaceAll('&', '&amp;')}</loc></url>`).join('')}</urlset>`); });
    const w = await world(t, []); const out = await w.crawl({ mode: 'sitemap', render: 'never', concurrency: 1, max_pages: 3, answer_seconds: 20, start_urls: [base + '/'] });
    assert.deepEqual(new Set([...out.not_tried, ...out.failures].map(p => p.url)), new Set(all.map(p => base + p)));
  });
  test('links', async t => {
    const base = await listen(t, (q, r) => { r.setHeader('content-type', 'text/html'); if (q.url !== '/') { r.statusCode = 404; return r.end(); } r.end(ok + odd.map(p => `<a href="${p.replaceAll('&', '&amp;')}">x</a>`).join('')); });
    const w = await world(t, []); const out = await w.crawl({ mode: 'crawl', render: 'never', max_pages: 1, start_urls: [base + '/'] });
    assert.deepEqual(out.not_tried.map(p => p.url).sort(), odd.map(p => base + p).sort());
  });
});

test('a page without a <body> tag has the same text through Firecrawl as over HTTP', async t => {
  const bare = `<!doctype html><title>t</title><p>${'word '.repeat(300)}</p>`; const base = await listen(t, (q, r) => { if (q.url === '/robots.txt') { r.statusCode = 404; return r.end(); } r.setHeader('content-type', 'text/html'); r.end(bare); });
  const read = async (render, firecrawlFetcher) => (await runCrawl({ mode: 'page', render, start_urls: [base + '/'] }, crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', FIRECRAWL_URL: 'http://127.0.0.1:1' }), { firecrawlFetcher })).records[0];
  const http1 = await read('never'); const fc = await read('always', async () => Response.json({ success: true, data: { rawHtml: bare, metadata: { url: base + '/', statusCode: 200 } } }));
  assert.deepEqual([http1.fetched_via, fc.fetched_via], ['http', 'firecrawl']); assert.ok(http1.text.length > 1000); assert.equal(fc.text, http1.text);
});

test('a crawl process that is stuck in a computation ends when its server is killed', { skip: !linux && 'reads /proc', timeout: 60_000 }, async t => {
  // The crawl of the search pattern above, in a server process of its own.
  let base; const asked = []; base = await listen(t, (q, r) => { asked.push(q.url); if (q.url === '/robots.txt') { r.statusCode = 404; return r.end(); } r.setHeader('content-type', 'text/xml'); r.end(`<urlset><url><loc>${base}/${'a'.repeat(1500)}</loc></url></urlset>`); });
  const main = `import { createServer } from ${JSON.stringify(new URL('../src/server.mjs', import.meta.url).href)};
    const s = createServer({ env: { CRAWL_TOKEN: '${TOKEN}', CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_STALL_SECONDS: '60' } }).listen(0, '127.0.0.1', () => console.log(s.address().port));`;
  const server = spawn(process.execPath, ['--input-type=module', '-e', main], { stdio: ['ignore', 'pipe', 'ignore'] }); t.after(() => server.kill('SIGKILL'));
  const port = Number(await new Promise(r => server.stdout.once('data', r)));
  fetch(`http://127.0.0.1:${port}/v1/crawl`, { method: 'POST', headers: auth, body: JSON.stringify({ mode: 'sitemap', render: 'never', include_patterns: ['**a**a**a**a**b'], start_urls: [base + '/'] }) }).catch(() => {});
  await until(() => asked.includes('/sitemap.xml'), 'the sitemap was read'); await delay(1000);
  const child = readdirSync('/proc').filter(p => /^\d+$/.test(p) && statOf(p).ppid === server.pid && statOf(p).cmd.includes('crawl-child.mjs')).map(Number); assert.equal(child.length, 1);
  t.after(() => { try { process.kill(child[0], 'SIGKILL'); } catch {} });
  server.kill('SIGKILL'); await until(() => !statOf(child[0]).cmd, 'the crawl process ends', 10_000);
});
