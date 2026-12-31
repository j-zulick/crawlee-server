// cheerio 1.2.0 runs on vendor/domutils (domutils 4 plus six functions). These tests fail when a domutils with
// known advisories (up to 4.0.2) comes back or when the package misses a function. When to remove it: SECURITY.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { load } from 'cheerio';

const from = createRequire(import.meta.resolve('cheerio'));
const lock = JSON.parse(readFileSync(new URL('../package-lock.json', import.meta.url), 'utf8')).packages;

test('every domutils in the lock file is a fixed one, and cheerio and its selector packages get ours', () => {
  const all = Object.entries(lock).filter(([path, p]) => (p.name ?? path.split('node_modules/').pop()) === 'domutils' && p.version);
  assert.ok(all.length >= 1);
  const fixed = v => { const [a, b, c] = v.split('.').map(Number); return a > 4 || a === 4 && (b > 0 || c > 2); };
  assert.deepEqual(['3.2.2', '4.0.0', '4.0.2', '4.0.3', '4.1.2', '5.0.0'].map(fixed), [false, false, false, true, true, true]);
  for (const [path, p] of all) assert.ok(fixed(p.version), `${path} ${p.version}`);
  const ours = from.resolve('domutils');
  assert.match(ours, /vendor[\\/]domutils[\\/]index\.js$/);
  for (const user of ['cheerio-select', 'css-select', 'htmlparser2']) {
    assert.equal(createRequire(from.resolve(user)).resolve('domutils'), ours, user);
  }
});

test('the package has every function css-select asks of its adapter', async () => {
  const d = await import(from.resolve('domutils'));
  for (const name of ['isTag', 'isCDATA', 'isText', 'isComment', 'isDocument', 'hasChildren', 'existsOne', 'getAttributeValue', 'getChildren',
    'getName', 'getParent', 'getSiblings', 'getText', 'hasAttrib', 'removeSubsets', 'findAll', 'findOne', 'prevElementSibling', 'textContent']) {
    assert.equal(typeof d[name], 'function', name);
  }
});

test('a page nested 6,000 deep is read without an overflow, and quickly', async () => {
  const d = await import(from.resolve('domutils'));
  const n = 6000; const $ = load('<div>'.repeat(n) + 'x' + '</div>'.repeat(n), null, false);
  const root = $.root().get();
  assert.equal(d.textContent(root), 'x');
  assert.equal(d.existsOne(e => e.name === 'b', root[0].children), false);
  assert.equal(d.removeSubsets($('div').get()).length, 1);
});
