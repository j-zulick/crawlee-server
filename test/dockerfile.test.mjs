// The image builds run tests in Dockerfile RUN steps. A failing test must fail the build, so each such step has to pass
// the test's exit code on. The steps run here in a shell where node, cd, cp and rm are stubs
// and PATH is empty, so nothing is built or deleted. Keep absolute command paths (/bin/rm) out of those steps: they would run.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';

const file = new URL('../Dockerfile', import.meta.url);
// The image build copies test/ but not the Dockerfile.
const skip = existsSync(file) ? false : 'no Dockerfile here (inside the image build)';
const testSteps = () => readFileSync(file, 'utf8').replace(/\\\n/g, ' ').split('\n')
  .filter(line => /^RUN .*\bnode --test\b/.test(line)).map(line => line.slice(4));

const X86 = 'linux/amd64'; const ARM = 'linux/arm64';
function exitCode(step, nodeExit, env) {
  const stubs = `node() { return ${nodeExit}; }; cd() { :; }; cp() { :; }; rm() { :; }; `;
  const r = spawnSync('/bin/sh', ['-c', stubs + step], { env: { PATH: '/nonexistent', TESTS: 'native', ...env }, encoding: 'utf8' });
  assert.equal(r.stderr, ''); // any other command is not found and shows up here
  return r.status;
}

test('image build: a failing test fails its RUN step', { skip }, () => {
  const steps = testSteps();
  assert.equal(steps.length, 2, 'the full suite in the build stage and the browser tests in the browser stage');
  const tested = [{}, { BUILDPLATFORM: X86, TARGETPLATFORM: X86 }, { BUILDPLATFORM: ARM, TARGETPLATFORM: ARM }, { BUILDPLATFORM: X86, TARGETPLATFORM: ARM, TESTS: 'all' }];
  for (const step of steps) for (const env of tested) {
    assert.equal(exitCode(step, 1, env), 1, `failing test, ${JSON.stringify(env)}: ${step}`);
    assert.equal(exitCode(step, 0, env), 0, `passing test, ${JSON.stringify(env)}: ${step}`);
  }
});

test('image build: under emulation the tests do not run, and the release needs them to pass on a real arm64 machine', { skip }, () => {
  for (const step of testSteps()) assert.equal(exitCode(step, 1, { BUILDPLATFORM: X86, TARGETPLATFORM: ARM }), 0);
  const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(release, /\n  arm64:\n    runs-on: ubuntu-24\.04-arm\n[\s\S]*docker build --build-arg TESTS=all --target browser/);
  assert.match(release, /\n  image:\n    needs: arm64\n/);
});
