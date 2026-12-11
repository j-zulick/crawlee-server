// Smoke test for examples/client.mjs: the example runs against a local server and fixture site. Offline; no Chromium.
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFixture } from './fixture-site.mjs';
import { createServer } from '../src/server.mjs';

const EXAMPLE = fileURLToPath(new URL('../examples/client.mjs', import.meta.url));
// Resolves (never rejects) with the exit code and output, so failures show up in the assertions.
const run = (args, env) => new Promise(resolve => {
  execFile(process.execPath, [EXAMPLE, ...args], { env, timeout: 60_000 }, (err, stdout, stderr) =>
    resolve({ code: err ? (typeof err.code === 'number' ? err.code : -1) : 0, stdout, stderr }));
});
const baseEnv = { PATH: process.env.PATH, HOME: process.env.HOME };

test('examples/client.mjs: without CRAWL_TOKEN it prints usage and exits 2', async () => {
  const r = await run(['https://example.test/'], baseEnv);
  assert.equal(r.code, 2, r.stderr);
  assert.match(r.stderr, /usage:/);
});

test('examples/client.mjs: crawls the fixture site through a local server and prints status and stats', async t => {
  const token = 'e'.repeat(32);
  const { server: fx, base } = await startFixture({ n: 3, duplicate: false });
  const srv = createServer({ env: { CRAWL_TOKEN: token, CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' } });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => { srv.close(); fx.close(); });
  const r = await run([base + '/inventory', base + '/inventory/*'], { ...baseEnv, CRAWL_URL: `http://127.0.0.1:${srv.address().port}`, CRAWL_TOKEN: token });
  assert.equal(r.code, 0, r.stderr);
  // The example prints a JSON summary, then one line per record ("- [via] title").
  const summary = JSON.parse(r.stdout.slice(0, r.stdout.indexOf('\n}') + 2));
  assert.ok('status' in summary, r.stdout);
  assert.ok(summary.stats && typeof summary.stats.records === 'number', r.stdout);
  assert.ok(summary.stats.records > 0, r.stdout);
});
