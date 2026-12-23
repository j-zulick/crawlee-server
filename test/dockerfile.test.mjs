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

function exitCode(step, nodeExit, arch) {
  const stubs = `node() { return ${nodeExit}; }; cd() { :; }; cp() { :; }; rm() { :; }; `;
  const r = spawnSync('/bin/sh', ['-c', stubs + step], { env: { PATH: '/nonexistent', ...(arch === undefined ? {} : { TARGETARCH: arch }) }, encoding: 'utf8' });
  assert.equal(r.stderr, ''); // any other command is not found and shows up here
  return r.status;
}

test('image build: a failing test fails its RUN step', { skip }, () => {
  const steps = testSteps();
  assert.equal(steps.length, 2, 'the full suite in the build stage and the browser tests in the browser stage');
  for (const step of steps) for (const arch of [undefined, 'amd64']) {
    assert.equal(exitCode(step, 1, arch), 1, `failing test, TARGETARCH=${arch}: ${step}`);
    assert.equal(exitCode(step, 0, arch), 0, `passing test, TARGETARCH=${arch}: ${step}`);
  }
});

test('image build: the browser tests do not run on arm64, and that step still succeeds', { skip }, () => {
  assert.equal(exitCode(testSteps()[1], 1, 'arm64'), 0);
});
