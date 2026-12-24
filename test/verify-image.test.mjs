// deploy/komodo/verify-image.sh must not fail before a release has published its images, and must fail when they are
// missing or bad after it. docker, git and curl are stubs here; nothing is pulled.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const script = new URL('../deploy/komodo/verify-image.sh', import.meta.url);
// The image build copies test/ but not deploy/.
const skip = !existsSync(script) ? 'no deploy/ here (inside the image build)' : ['bash', 'jq', 'openssl'].some(c => spawnSync(c, ['--version']).error) ? 'needs bash, jq and openssl' : false;
const UNKNOWN = 'manifest unknown'; const OUTAGE = 'received unexpected HTTP status: 503';

function run(t, { event, inspect = '', tag = '', gitExit = 0, pinned }) {
  const dir = mkdtempSync(join(tmpdir(), 'verify-')); t.after(() => rmSync(dir, { recursive: true }));
  const stub = (name, body) => { writeFileSync(join(dir, name), '#!/bin/sh\n' + body); chmodSync(join(dir, name), 0o755); };
  stub('docker', `case "$1" in manifest) ${inspect ? `echo "${inspect}" >&2; exit 1` : 'exit 0'} ;; port) echo 127.0.0.1:1 ;; *) echo id ;; esac`);
  stub('git', `${tag ? `echo "abc ${tag}"` : ':'}; exit ${gitExit}`);
  stub('curl', 'echo "{\\"ok\\":false}"');   // a container that is not healthy
  let file = readFileSync(script, 'utf8');
  if (pinned) file = file.replace(/^version=.*$/m, 'version=' + pinned);
  return spawnSync('bash', ['-c', file], { cwd: new URL('..', import.meta.url), env: { PATH: dir + ':' + process.env.PATH, HOME: dir, TMPDIR: dir, ...(event ? { GITHUB_EVENT_NAME: event } : {}) }, encoding: 'utf8' });
}

test('verify-image: a version that is not released yet is skipped on a pull request and on main', { skip }, t => {
  for (const event of ['pull_request', 'push']) {
    const r = run(t, { event, inspect: UNKNOWN }); assert.equal(r.status, 0, event + r.stderr); assert.match(r.stdout, /not released yet/);
  }
});

test('verify-image: a missing or bad image fails', { skip }, t => {
  const cases = {
    'after the release': { event: 'workflow_run', inspect: UNKNOWN },
    'started by hand': { event: 'workflow_dispatch', inspect: UNKNOWN },
    'on main, tag exists': { event: 'push', inspect: UNKNOWN, tag: 'refs/tags/v1' },
    'on main, tags cannot be read': { event: 'push', inspect: UNKNOWN, gitExit: 128 },
    'on main, a version that is not the one in package.json': { event: 'push', inspect: UNKNOWN, pinned: '0.0.1' },
    'registry outage on a pull request': { event: 'pull_request', inspect: OUTAGE },
    'registry outage on main': { event: 'push', inspect: OUTAGE },
    'published but not healthy': { event: 'workflow_run' },
  };
  for (const [name, c] of Object.entries(cases)) { const r = run(t, c); assert.notEqual(r.status, 0, name); assert.doesNotMatch(r.stdout, /not released yet/, name); }
});
