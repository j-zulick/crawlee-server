// The built -browser image, run with the limits it is deployed with (deploy/komodo/compose.browser.yaml: 2 GB of memory, no swap
// here): idle, its own memory stays level; a 1 MB page that unpacks to 1 GB must not end the container; and a container that is stopped
// answers its crawl first.
// Needs Docker on Linux with cgroup v2, so it is no part of `npm test`: node test/image-limits.mjs <image>
import http from 'node:http';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { readFileSync, existsSync } from 'node:fs';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const image = process.argv[2]; assert.ok(image, 'usage: node test/image-limits.mjs <image>');
const GB = 1024 ** 3; const mb = n => Math.round(n / 1048576) + ' MB';
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const token = randomBytes(32).toString('hex'); const words = 'word '.repeat(300); const ok = `<html><head><title>ok</title></head><body><p>${words}</p></body></html>`;

const gz = zlib.createGzip(); const parts = []; gz.on('data', c => parts.push(c)); gz.write('<html><body><p>'); const block = Buffer.alloc(10_000_000, 'a ');
for (let i = 0; i < 100; i++) if (!gz.write(block)) await once(gz, 'drain');
gz.end(); await once(gz, 'end'); const bomb = Buffer.concat(parts); assert.ok(bomb.length < 2_000_000);

// The container reaches the site under this name, which leads to the machine that runs Docker.
const HOST = 'fixture.internal'; const asked = [];
const site = http.createServer((q, r) => {
  asked.push(q.url); if (q.url.startsWith('/hang')) return; if (q.url === '/robots.txt') { r.statusCode = 404; return r.end(); }
  r.setHeader('content-type', 'text/html'); if (q.url.startsWith('/bomb')) { r.setHeader('content-encoding', 'gzip'); return r.end(bomb); } r.end(ok);
}).listen(0, '0.0.0.0'); await once(site, 'listening'); const base = `http://${HOST}:${site.address().port}`;

const run = (...env) => docker('run', '-d', '--init', '--read-only', '--tmpfs', '/tmp:size=512m', '--shm-size', '1g', '--memory', '2g', '--memory-swap', '2g', '--cpus', '2', '--pids-limit', '512',
  '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--restart', 'unless-stopped', '--stop-timeout', '15', '--add-host', `${HOST}:host-gateway`,
  '-e', `CRAWL_TOKEN=${token}`, '-e', `CRAWL_ALLOW_PRIVATE_HOSTS=${HOST}`, ...env.flatMap(e => ['-e', e]), '-p', '127.0.0.1::8794', image);
// Docker gives a container a new port when it starts again, so it is asked for each time.
const address = id => 'http://' + docker('port', id, '8794/tcp').split('\n')[0];
const groupOf = id => { const g = ['system.slice/docker-' + id + '.scope', 'docker/' + id].map(p => '/sys/fs/cgroup/' + p).find(existsSync); assert.ok(g, 'cgroup v2 of the container'); return g; };

// Nothing to do but health checks, 16,000 of them (more than five days' worth), each on its own connection: the server's own memory
// (anon) must stay level. Node lets it rise and cleans up, so the lowest reading of each round counts, and the first two rounds are
// the warm-up. Docker's figure also counts files that are read again and again, which the kernel gives back when memory is needed.
const LEVEL = 4 * 1048576, CEILING = 120 * 1048576;
const idleLows = async id => {
  const at = address(id) + '/healthz', file = groupOf(id) + '/memory.stat'; const anon = () => Number(/^anon (\d+)$/m.exec(readFileSync(file, 'utf8'))[1]);
  const check = () => new Promise((ok, no) => http.get(at, { agent: false, timeout: 5000 }, r => { r.resume(); r.on('end', () => r.statusCode === 200 ? ok() : no(new Error('health check answered ' + r.statusCode))); }).on('timeout', function () { this.destroy(new Error('no answer to a health check')); }).on('error', no));
  const lows = []; let low; const timer = setInterval(() => { low = Math.min(low, anon()); }, 20);
  try { for (let round = 0; round < 8; round++) { low = Infinity; let left = 2000; await Promise.all([1, 2, 3, 4].map(async () => { while (left-- > 0) await check(); })); lows.push(Math.min(low, anon())); } } finally { clearInterval(timer); }
  return lows;
};
const growth = lows => Math.min(...lows.slice(-3)) - Math.min(...lows.slice(2, 5));
const tell = (what, lows) => console.log(what, lows.map(mb).join(', '), '- growth after the warm-up:', (growth(lows) / 1048576).toFixed(1), 'MB');

const id = run();
let watching = true;
try {
  const url = () => address(id);
  const health = async () => { const r = await fetch(url() + '/healthz', { signal: AbortSignal.timeout(5000) }); return r.json(); };
  const up = async () => { for (let i = 0; ; i++) { try { return await health(); } catch (e) { if (i > 60) throw e; await delay(500); } } };
  const crawl = async (render, paths, more) => { const from = Date.now(); const r = await fetch(url() + '/v1/crawl', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'page', render, start_urls: paths.map(p => base + p), ...more }) }); return { code: r.status, seconds: (Date.now() - from) / 1000, ...(await r.json()) }; };
  const paths = list => (list ?? []).map(x => new URL(x.url).pathname).sort();
  const say = (what, out) => console.log(what, JSON.stringify({ code: out.code, status: out.status, error: out.error, seconds: out.seconds, stopped: out.stats?.stopped, read: paths(out.records), failures: out.failures?.map(f => [new URL(f.url).pathname, f.error]), not_tried: paths(out.not_tried) }));
  console.log('image', image, 'version', (await up()).version);

  const group = groupOf(id);
  const read = f => { try { return readFileSync(`${group}/${f}`, 'utf8'); } catch { return ''; } };
  assert.equal(Number(read('memory.max')), 2 * GB);
  let used = 0; (async () => { while (watching) { const all = Number(read('memory.current')), cache = Number(/^inactive_file (\d+)$/m.exec(read('memory.stat'))?.[1] ?? 0); if (all) used = Math.max(used, all - cache); await delay(50); } })();
  const begun = () => docker('inspect', '-f', '{{.RestartCount}} {{.State.StartedAt}} {{.State.OOMKilled}}', id); const first = begun(); assert.match(first, /^0 .* false$/);

  const lows = await idleLows(id); tell('idle, lowest memory in each 2000 health checks:', lows);
  assert.ok(growth(lows) < LEVEL, 'the memory of the server grows while it is idle'); assert.ok(Math.max(...lows) < CEILING, 'the idle server holds too much memory');

  // The same check on a server that is made to keep 1 kB of each request: it must notice, or it proves nothing.
  const LEAK = "import http from 'node:http'; const kept = [], emit = http.Server.prototype.emit; http.Server.prototype.emit = function (type, ...a) { if (type === 'request') kept.push(Array.from({ length: 128 }, (_, i) => i + 0.5)); return emit.call(this, type, ...a); };";
  const leaking = run('NODE_OPTIONS=--import=data:text/javascript,' + encodeURIComponent(LEAK).replaceAll("'", '%27'));
  try {
    for (let i = 0; ; i++) { try { if ((await fetch(address(leaking) + '/healthz')).ok) break; } catch (e) { if (i > 60) throw e; } await delay(500); }
    const kept = await idleLows(leaking); tell('  the same with 1 kB kept of each request:', kept); assert.ok(growth(kept) >= LEVEL, 'a leak of 1 kB in each request is not noticed');
  } finally { docker('rm', '-f', leaking); }

  for (const render of ['never', 'browser']) {
    used = 0; const out = await crawl(render, ['/1', '/bomb', '/2']); say(`1 GB page, render ${render}:`, out);
    const killed = Number(/^oom_kill (\d+)$/m.exec(read('memory.events'))?.[1]); console.log('  container memory at most', mb(used), 'of', mb(2 * GB), '- processes killed for memory:', killed, '- restarts, start, killed:', begun());
    assert.equal(out.code, 200); assert.deepEqual([paths(out.records).filter(p => p !== '/bomb'), begun()], [['/1', '/2'], first]);
    assert.ok([...paths(out.records), ...paths(out.failures)].includes('/bomb'), 'the page is named');
    // The page was really read: refused at its size limit over HTTP, unpacked in memory by the browser.
    if (render === 'never') assert.ok(out.failures.some(f => f.error === 'page_too_large')); else assert.ok(used > GB, 'the browser unpacked the page');
    assert.equal(killed, 0, 'the limit was reached');
    const next = await crawl(render, ['/3']); say('  next crawl:', next); assert.deepEqual([next.status, paths(next.records)], ['ok', ['/3']]);
  }

  for (const render of ['never', 'browser']) {
    const before = asked.length; const answer = crawl(render, ['/1', '/hang'], { concurrency: 1 }); answer.catch(() => {});
    for (const end = Date.now() + 30_000; !asked.slice(before).includes('/hang');) { assert.ok(Date.now() < end, 'the second page is asked for'); await delay(50); }
    const from = Date.now(); const stop = spawn('docker', ['stop', id], { stdio: 'inherit' }); const [out] = await Promise.all([answer, once(stop, 'exit')]); say(`container stopped, render ${render}:`, out);
    const code = docker('inspect', '-f', '{{.State.ExitCode}}', id); console.log('  stopped after', (Date.now() - from) / 1000, 's, exit code', code);
    assert.deepEqual([out.code, out.status, paths(out.records), paths(out.failures), out.stats.stopped, code], [200, 'partial', ['/1'], ['/hang'], 'server_stopping', '0']);
    docker('start', id); await up(); const next = await crawl(render, ['/3']); say('  after the restart:', next); assert.equal(next.status, 'ok');
  }
  console.log('PASS');
} catch (e) { console.log(docker('logs', '--tail', '40', id)); throw e; } finally { watching = false; docker('rm', '-f', id); site.closeAllConnections(); site.close(); }
