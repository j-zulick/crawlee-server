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

// What the server still holds after 2,000 health checks, and after 12,000: Node cleans up when it likes, so /memory, which exists
// only here, has it clean up first. `bytes`: how much the server is made to keep of each request.
async function held(bytes) {
  const PROBE = `import http from 'node:http'; import v8 from 'node:v8'; import vm from 'node:vm'; v8.setFlagsFromString('--expose-gc'); const gc = vm.runInNewContext('gc'), kept = [], emit = http.Server.prototype.emit;
    http.Server.prototype.emit = function (type, ...a) { if (type === 'request' && a[0].url === '/memory') { gc(); gc(); const m = process.memoryUsage(); return a[1].end(String(m.heapUsed + m.external)); } if (type === 'request' && ${bytes}) kept.push(Array.from({ length: ${bytes / 8} }, (_, i) => i + 0.5)); return emit.call(this, type, ...a); };`;
  const id = run('NODE_OPTIONS=--import=data:text/javascript,' + encodeURIComponent(PROBE).replaceAll("'", '%27'));
  try {
    const at = address(id);
    const get = path => new Promise((ok, no) => http.get(at + path, { agent: false, signal: AbortSignal.timeout(10_000) }, r => { let text = ''; r.on('data', d => { text += d; }).on('error', no).on('end', () => (r.statusCode === 200 ? ok(text) : no(new Error(`${path} answered ${r.statusCode}`)))); }).on('error', no));
    for (let i = 0; ; i++) { try { await get('/healthz'); break; } catch (e) { if (i > 60) throw e; await delay(500); } }
    const after = async n => { await Promise.all([1, 2, 3, 4].map(async () => { while (n-- > 0) await get('/healthz'); })); return Number(await get('/memory')); };
    const first = await after(2000), last = await after(10_000); assert.ok(first > 0);
    console.log(`12,000 health checks, ${bytes} bytes kept of each: held ${(first / 1048576).toFixed(2)} MB, then ${(last / 1048576).toFixed(2)} MB`);
    return last - first;
  } catch (e) { console.log(docker('logs', '--tail', '40', id)); throw e; } finally { docker('rm', '-f', id); }
}
// At most 75 bytes for each check, and a server that keeps 256 must be noticed, or this proves nothing.
const LEVEL = 750_000; let grown;
try { grown = [await held(0), await held(256)]; } catch (e) { site.closeAllConnections(); site.close(); throw e; }

const id = run();
let watching = true;
try {
  assert.ok(grown[0] < LEVEL, 'the server keeps something of each health check'); assert.ok(grown[1] > 2 * LEVEL, 'a leak of 256 bytes in each check is not noticed');
  const url = () => address(id);
  const health = async () => { const r = await fetch(url() + '/healthz', { signal: AbortSignal.timeout(5000) }); return r.json(); };
  const up = async () => { for (let i = 0; ; i++) { try { return await health(); } catch (e) { if (i > 60) throw e; await delay(500); } } };
  const crawl = async (render, paths, more) => { const from = Date.now(); const r = await fetch(url() + '/v1/crawl', { method: 'POST', headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'page', render, start_urls: paths.map(p => base + p), ...more }) }); return { code: r.status, seconds: (Date.now() - from) / 1000, ...(await r.json()) }; };
  const paths = list => (list ?? []).map(x => new URL(x.url).pathname).sort();
  const say = (what, out) => console.log(what, JSON.stringify({ code: out.code, status: out.status, error: out.error, seconds: out.seconds, stopped: out.stats?.stopped, read: paths(out.records), failures: out.failures?.map(f => [new URL(f.url).pathname, f.error]), not_tried: paths(out.not_tried) }));
  console.log('image', image, 'version', (await up()).version);

  const group = ['system.slice/docker-' + id + '.scope', 'docker/' + id].map(p => '/sys/fs/cgroup/' + p).find(existsSync); assert.ok(group, 'cgroup v2 of the container');
  const read = f => { try { return readFileSync(`${group}/${f}`, 'utf8'); } catch { return ''; } };
  assert.equal(Number(read('memory.max')), 2 * GB);
  let used = 0; (async () => { while (watching) { const all = Number(read('memory.current')), cache = Number(/^inactive_file (\d+)$/m.exec(read('memory.stat'))?.[1] ?? 0); if (all) used = Math.max(used, all - cache); await delay(50); } })();
  const begun = () => docker('inspect', '-f', '{{.RestartCount}} {{.State.StartedAt}} {{.State.OOMKilled}}', id); const first = begun(); assert.match(first, /^0 .* false$/);

  // Nothing to do but health checks, as many as in 8 hours: the server's own memory (anon) must not grow. Docker's figure also counts
  // files that the checks read again and again (active_file), which the kernel gives back when memory is needed.
  const split = () => Object.fromEntries(['anon', 'active_file', 'inactive_file', 'slab'].map(k => [k, Number(new RegExp(`^${k} (\\d+)$`, 'm').exec(read('memory.stat'))?.[1])]));
  const idle = []; const idleNow = n => { const m = split(); idle.push(m.anon); console.log(`idle after ${n} health checks:`, Object.entries({ docker: Number(read('memory.current')) - m.inactive_file, ...m }).map(([k, v]) => `${k} ${mb(v)}`).join(', ')); };
  const CHECK = "fetch('http://127.0.0.1:8794/healthz').then(async r=>{await r.text();process.exit(r.ok?0:1)}).catch(()=>process.exit(1))";
  await delay(3000); idleNow(0);
  for (let n = 0; n < 960; n += 160) { docker('exec', id, 'sh', '-c', `for i in $(seq 160); do node -e "${CHECK}" || exit 1; done`); await delay(1000); idleNow(n + 160); }
  // It rises and falls as Node cleans up, and rises once while it warms up (the first two readings): so low points are compared.
  assert.ok(Math.min(...idle.slice(-2)) - Math.min(...idle.slice(2)) < 20 * 1048576, 'the memory of the server grows while it is idle');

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
