// Plain HTTP mode connects only to an address that was checked: the name is looked up once for each connection, by AddressGuard.
// The names here exist only in the tests: policy.resolver answers for them, and policy.connect leads the connection to the
// test's own site and writes down which addresses it was given.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { runCrawl, crawlPolicy, releasableClient, LimitedClient } from '../src/crawl.mjs';
import { AddressGuard } from '../src/address-guard.mjs';
import { UrlRefused } from '../src/ssrf.mjs';

const PUBLIC = '93.184.216.34', OTHER = '93.184.216.35', PRIVATE = '10.0.0.7';

async function setUp(t, { answers = {}, page = () => null } = {}) {
  const seen = [];
  const site = http.createServer((req, res) => {
    const base = `http://${req.headers.host}`; seen.push(`${req.headers.host}${req.url}`);
    const own = page(req, base); if (own) { res.writeHead(own.status ?? 200, { 'content-type': 'text/html', ...own.headers }); return res.end(own.body ?? ''); }
    if (req.url === '/robots.txt') { res.statusCode = 404; return res.end(); }
    if (req.url === '/sitemap.xml') return res.end(`<urlset><loc>${base}/a</loc></urlset>`);
    res.setHeader('content-type', 'text/html'); res.end('<title>Page</title><p>Some words on a page.</p>');
  }).listen(0, '127.0.0.1');
  await once(site, 'listening'); t.after(() => { site.closeAllConnections(); site.close(); });
  const lookups = []; const connected = [];
  const resolver = async host => {
    lookups.push(host); const list = answers[host]; if (!list) throw Object.assign(new Error('no such name'), { code: 'ENOTFOUND' });
    const n = lookups.filter(h => h === host).length; return [].concat(list[Math.min(n, list.length) - 1]).map(address => ({ address, family: net.isIP(address) }));
  };
  const connect = ({ host, port, lookup }) => {
    lookup(host, { all: true }, (_, list) => connected.push({ host, port, addresses: list.map(a => a.address) }));
    return net.connect(site.address().port, '127.0.0.1');
  };
  return { site, seen, lookups, connected, policy: { ...crawlPolicy({ CRAWL_MAX_SECONDS: '60' }), resolver, connect } };
}
const closed = socket => new Promise(resolve => socket.once('close', resolve));
const crawl = (policy, req) => runCrawl({ render: 'never', max_pages: 5, ...req }, policy);

// The answer turns private at the first lookup, the second, and so on, until the crawl makes fewer lookups than that. So every
// lookup of the crawl is once the first one with the private answer: those of the checks, and those of the connections.
for (const [what, req, page] of [
  ['a page', { start_urls: ['http://turns.test/'] }],
  ['a sitemap', { mode: 'sitemap', start_urls: ['http://turns.test/'] }],
  ['a redirect target', { start_urls: ['http://good.test/go'], same_domain_only: false }, r => (r.url === '/go' ? { status: 302, headers: { location: 'http://turns.test/in' } } : null)],
]) test(`a name that turns private at any moment is never connected to: ${what}`, async t => {
  let atConnection = 0;
  for (let turn = 1; ; turn++) {
    assert.ok(turn < 30);
    const { policy, lookups, connected } = await setUp(t, { answers: { 'good.test': [PUBLIC], 'turns.test': [...Array(turn - 1).fill(PUBLIC), PRIVATE] }, page });
    let refusedAtConnection = false; const own = policy.resolver;
    policy.resolver = async (...args) => { const list = await own(...args); if (list[0].address === PRIVATE && new Error().stack.includes('address-guard.mjs')) refusedAtConnection = true; return list; };
    const answer = await crawl(policy, req).catch(e => { if (e instanceof UrlRefused) return e.refused; throw e; });
    if (lookups.filter(h => h === 'turns.test').length < turn) break;
    assert.ok(!connected.some(c => c.addresses.includes(PRIVATE)), `turn ${turn}`);
    assert.match(JSON.stringify(answer), /private_address/, `turn ${turn}`);
    if (refusedAtConnection) atConnection++;
  }
  assert.ok(atConnection, 'at least once only the connection saw the private address');
});

test('a connection goes to the very addresses that were checked, whatever the name server says next', async t => {
  const answers = { 'site.test': [[PUBLIC, OTHER], PRIVATE] };
  const { policy, lookups, connected } = await setUp(t, { answers }); const guard = new AddressGuard(policy); const client = releasableClient(undefined, guard);
  const response = await client.sendRequest(new Request('http://site.test/x')); assert.match(await response.text(), /Some words/);
  assert.deepEqual(lookups, ['site.test'], 'one lookup for one connection');
  assert.deepEqual(connected, [{ host: 'site.test', port: 80, addresses: [PUBLIC, OTHER] }]);
  client.release();
});

test('every request of a crawl goes through the guard: robots.txt, sitemap, pages, a redirect to another site', async t => {
  const { policy, seen, connected } = await setUp(t, { answers: { 'one.test': [PUBLIC], 'two.test': [OTHER] }, page: req => (req.url === '/a' ? { status: 301, headers: { location: 'http://two.test/b' } } : null) });
  const r = await crawl(policy, { mode: 'sitemap', start_urls: ['http://one.test/'], same_domain_only: false });
  for (const u of ['one.test/robots.txt', 'one.test/sitemap.xml', 'one.test/a', 'two.test/b']) assert.ok(seen.includes(u), `${u} in ${seen}`);
  assert.deepEqual([...new Set(connected.map(c => `${c.host} ${c.addresses}`))].sort(), [`one.test ${PUBLIC}`, `two.test ${OTHER}`]);
  assert.ok(r.stats);
});

test('the request itself is the same with and without the guard', async t => {
  const heads = [];
  const site = http.createServer((req, res) => { heads.push([req.method, req.url, req.rawHeaders]); res.end('ok'); }).listen(0, '127.0.0.1'); await once(site, 'listening'); t.after(() => { site.closeAllConnections(); site.close(); });
  const policy = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' }); const url = `http://127.0.0.1:${site.address().port}/p?q=1`;
  for (const guard of [null, new AddressGuard(policy)]) { const c = releasableClient(undefined, guard); await (await c.sendRequest(new Request(url, { headers: { 'user-agent': 'x', 'accept-language': 'en' } }))).text(); c.release(); }
  assert.equal(heads.length, 2); assert.deepEqual(heads[1], heads[0]);
});

test('a TLS connection is passed on untouched, with the name of the site', async t => {
  let hello = null; const site = net.createServer(s => { s.on('error', () => {}); s.once('data', d => { hello = d; s.destroy(); }); }).listen(0, '127.0.0.1'); await once(site, 'listening'); t.after(() => site.close());
  const policy = { ...crawlPolicy({}), resolver: async () => [{ address: PUBLIC, family: 4 }], connect: () => net.connect(site.address().port, '127.0.0.1') };
  const client = releasableClient(undefined, new AddressGuard(policy)); t.after(() => client.release());
  await assert.rejects(client.sendRequest(new Request('https://secure.test/')));
  assert.equal(hello?.[0], 0x16); assert.ok(hello.includes('secure.test'));
});

test('a site that refuses, has no name or never answers fails as before, and is not called refused', async t => {
  const gone = net.createServer().listen(0, '127.0.0.1'); await once(gone, 'listening'); const port = gone.address().port; gone.close(); await once(gone, 'close');
  const { policy } = await setUp(t, { answers: { 'down.test': [PUBLIC], 'silent.test': [PUBLIC] } });
  const quiet = net.createServer(s => s.on('error', () => {})).listen(0, '127.0.0.1'); await once(quiet, 'listening'); t.after(() => quiet.close());
  policy.connect = ({ host }) => net.connect(host === 'down.test' ? port : quiet.address().port, '127.0.0.1');
  const client = releasableClient(new LimitedClient(2000), new AddressGuard(policy)); t.after(() => client.release());
  for (const host of ['down.test', 'nowhere.test']) await assert.rejects(client.sendRequest(new Request(`http://${host}/`)), e => !(e instanceof UrlRefused) && e.name === 'ConnectError' && e.message.includes(host === 'down.test' ? 'connection refused' : 'dns_failed'));
  await assert.rejects(client.sendRequest(new Request('http://silent.test/'), { timeoutMillis: 200 }), { name: 'TimeoutError' });
});

test('a name lookup that takes too long is named as the reason, and a slow one that answers is waited for', { timeout: 60_000 }, async t => {
  const { policy, connected } = await setUp(t, { answers: { 'slow.test': [PUBLIC], 'later.test': [PUBLIC] } }); const own = policy.resolver;
  policy.resolver = (host, ...more) => host === 'stuck.test' ? new Promise(() => {}) : new Promise(r => setTimeout(r, host === 'slow.test' ? 10_500 : 600)).then(() => own(host, ...more));
  const client = releasableClient(new LimitedClient(30_000), new AddressGuard(policy)); t.after(() => client.release());
  const [slow] = await Promise.all([
    client.sendRequest(new Request('http://slow.test/')),
    assert.rejects(releasableClient(new LimitedClient(30_000), new AddressGuard({ ...policy, lookupMs: 300 })).sendRequest(new Request('http://stuck.test/')), { name: 'ConnectError', message: 'Failed to connect to the server: the name lookup took too long' }),
  ]);
  assert.equal(slow.status, 200);
  // The crawl ends while a name is looked up: nothing is connected to any more.
  const last = assert.rejects(client.sendRequest(new Request('http://later.test/'))); await new Promise(r => setTimeout(r, 200)); client.release(); await last;
  await new Promise(r => setTimeout(r, 800)); assert.ok(!connected.some(c => c.host === 'later.test'));
});

// A page has 20 seconds in all, for the check of its address, the lookup for its connection, and its answer.
for (const [what, checkMs, connectionMs, error] of [
  ['only that of the connection', 0, Infinity, 'Failed to connect to the server: the name lookup took too long'],
  ['the check before it', Infinity, 0, 'Navigation timed out after 20 seconds: the name lookup took too long'],
  ['both, together too slow', 12_000, 12_000, 'Navigation timed out after 20 seconds: the name lookup took too long'],
]) test(`a page that fails because its name is not looked up in time says so: ${what}`, { timeout: 90_000 }, async t => {
  // Every connection is a new one, so the page needs a lookup of its own. Lookups are slow once robots.txt was asked for.
  let robots = false; const { policy } = await setUp(t, { answers: { 'slow.test': [PUBLIC] }, page: r => { robots ||= r.url === '/robots.txt'; return { status: r.url === '/robots.txt' ? 404 : 200, headers: { connection: 'close' }, body: '<title>Page</title><p>Words</p>' }; } }); const own = policy.resolver;
  policy.resolver = async (...args) => { const ms = robots ? (new Error().stack.includes('address-guard.mjs') ? connectionMs : checkMs) : 0; if (ms === Infinity) await new Promise(() => {}); if (ms) await new Promise(r => setTimeout(r, ms)); return own(...args); };
  const r = await crawl(policy, { mode: 'page', start_urls: ['http://slow.test/'] });
  assert.deepEqual([r.records.length, r.failures.map(f => f.error)], [0, [error]]);
});

test('a redirect on the same site whose name is not looked up in time says so', { timeout: 90_000 }, async t => {
  let hop = false; const { policy } = await setUp(t, { answers: { 'slow.test': [PUBLIC] }, page: r => { hop = r.url === '/'; return hop ? { status: 302, headers: { location: '/x', connection: 'close' } } : { status: 404, headers: { connection: 'close' } }; } }); const own = policy.resolver;
  policy.resolver = (...args) => (hop && !/address-guard\.mjs|preNavigationHooks/.test(new Error().stack) ? new Promise(() => {}) : own(...args));
  const r = await crawl(policy, { mode: 'page', start_urls: ['http://slow.test/'] });
  assert.deepEqual(r.failures.map(f => f.error), ['Navigation timed out after 20 seconds: the name lookup took too long']);
});

test('a lookup left over from the first try is not the reason of the second', { timeout: 90_000 }, async t => {
  const { policy } = await setUp(t, { answers: { 'slow.test': [PUBLIC] } }); const own = policy.resolver; let stuck = 0;
  const quiet = net.createServer(s => s.on('error', () => {})).listen(0, '127.0.0.1'); await once(quiet, 'listening'); t.after(() => quiet.close());
  policy.respectRobots = false; policy.connect = () => net.connect(quiet.address().port, '127.0.0.1');
  policy.resolver = (...args) => (new Error().stack.includes('preNavigationHooks') && !stuck++ ? new Promise(() => {}) : own(...args));
  const r = await crawl(policy, { mode: 'page', start_urls: ['http://slow.test/'] });
  assert.ok(stuck > 1); assert.deepEqual(r.failures.map(f => f.error), ['Navigation timed out after 20 seconds.']);
});

test('a page that is slow itself is not said to be slow to look up', { timeout: 90_000 }, async t => {
  const { policy } = await setUp(t, { answers: { 'slow.test': [PUBLIC] } });
  const quiet = net.createServer(s => s.on('error', () => {})).listen(0, '127.0.0.1'); await once(quiet, 'listening'); t.after(() => quiet.close());
  policy.respectRobots = false; policy.connect = () => net.connect(quiet.address().port, '127.0.0.1');
  const r = await crawl(policy, { mode: 'page', start_urls: ['http://slow.test/'] });
  assert.deepEqual(r.failures.map(f => f.error), ['Navigation timed out after 20 seconds.']);
});

test('a proxy set with CRAWL_PROXY_URL is used instead of the guard', async t => {
  let asked = 0; const proxy = http.createServer((req, res) => { asked++; res.end('from the proxy'); }).listen(0, '127.0.0.1'); await once(proxy, 'listening'); t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const guard = new AddressGuard(crawlPolicy({})); guard.start = () => { throw new Error('guard used'); };
  const client = releasableClient(undefined, guard); const response = await client.sendRequest(new Request('http://any.test/'), { proxyUrl: `http://127.0.0.1:${proxy.address().port}` });
  assert.equal(await response.text(), 'from the proxy'); assert.equal(asked, 1); client.release();
});

test('with CRAWL_PROXY_URL a crawl asks that proxy for robots.txt and for the page', async t => {
  const asked = []; const proxy = http.createServer((q, r) => { asked.push(q.url); if (/robots/.test(q.url)) return r.end('User-agent: *\nDisallow: /secret\n'); r.setHeader('content-type', 'text/html'); r.end('<title>Page</title><p>Words</p>'); }).listen(0, '127.0.0.1'); await once(proxy, 'listening'); t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const own = crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: 'behind.invalid', CRAWL_PROXY_URL: `http://127.0.0.1:${proxy.address().port}` });
  const r = await crawl(own, { mode: 'page', start_urls: ['http://behind.invalid/secret', 'http://behind.invalid/open'] });
  assert.deepEqual(r.records.map(x => x.url), ['http://behind.invalid/open']);
  assert.deepEqual([...new Set(asked)].sort(), ['http://behind.invalid/open', 'http://behind.invalid/robots.txt']);
});

// Without a length only a proper close says that the page is whole.
for (const [how, whole] of [['resetAndDestroy', false], ['end', true]]) test(`a page without a length whose connection ends by ${how} is ${whole ? 'whole' : 'a failure'}`, async t => {
  const site = net.createServer(s => { s.on('error', () => {}); s.once('data', d => {
    if (String(d).includes('/robots.txt')) return s.end('HTTP/1.1 404 x\r\ncontent-length: 0\r\nconnection: close\r\n\r\n');
    s.write(`HTTP/1.1 200 OK\r\ncontent-type: text/html\r\nconnection: close\r\n\r\n<title>t</title><p>${'word '.repeat(2000)}`); setTimeout(() => s[how](), 100);
  }); }).listen(0, '127.0.0.1'); await once(site, 'listening'); t.after(() => site.close());
  const r = await crawl(crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' }), { mode: 'page', start_urls: [`http://127.0.0.1:${site.address().port}/`] });
  assert.deepEqual([r.records.length, r.failures.length], whole ? [1, 0] : [0, 1]);
});

test('a page of 5 MB without a length arrives whole, also when it is read slowly', async t => {
  const body = 'x'.repeat(5_000_000); const site = net.createServer(s => { s.on('error', () => {}); s.once('data', () => s.end(`HTTP/1.1 200 OK\r\nconnection: close\r\n\r\n${body}`)); }).listen(0, '127.0.0.1'); await once(site, 'listening'); t.after(() => site.close());
  const client = releasableClient(undefined, new AddressGuard(crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' }))); t.after(() => client.release());
  const response = await client.sendRequest(new Request(`http://127.0.0.1:${site.address().port}/`)); let size = 0;
  for await (const chunk of response.body) { size += chunk.length; if (size < 1_000_000) await new Promise(r => setTimeout(r, 20)); }
  assert.equal(size, body.length);
});

test('a site that refuses the connection is a plain failure of its page', async t => {
  const gone = net.createServer().listen(0, '127.0.0.1'); await once(gone, 'listening'); const { port } = gone.address(); gone.close(); await once(gone, 'close');
  const r = await crawl(crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1' }), { mode: 'page', start_urls: [`http://127.0.0.1:${port}/`] });
  assert.equal(r.failures.length, 1); assert.match(r.failures[0].error, /^Failed to connect to the server: connection refused/);
});

test('an IPv6 address that is refused only at the connection is called refused', async t => {
  const guard = new AddressGuard(crawlPolicy({})); const client = releasableClient(undefined, guard); t.after(() => client.release());
  await assert.rejects(client.sendRequest(new Request('http://[fd00::1]/')), { name: 'UrlRefused', reason: 'private_address' });
});

test('the end of the crawl closes the guard and its connections; an unfinished or strange handshake holds nothing', async t => {
  const { policy, site } = await setUp(t, { answers: { 'site.test': [PUBLIC] } }); const guard = new AddressGuard(policy);
  const client = releasableClient(undefined, guard); await (await client.sendRequest(new Request('http://site.test/'))).text();
  const port = Number(new URL(await guard.start()).port);
  const strange = net.connect(port, '127.0.0.1'); strange.on('error', () => {}); strange.write('GET / HTTP/1.1\r\n\r\n'.padEnd(400)); await closed(strange);
  const half = net.connect(port, '127.0.0.1'); half.on('error', () => {}); await once(half, 'connect'); half.write(Buffer.from([5]));
  const over = closed(half); client.release(); await over;
  await assert.rejects(once(net.connect(port, '127.0.0.1'), 'connect'), { code: 'ECONNREFUSED' });
  for (let i = 0; i < 50 && await new Promise(r => site.getConnections((_, n) => r(n))); i++) await new Promise(r => setTimeout(r, 20));
  assert.equal(await new Promise(r => site.getConnections((_, n) => r(n))), 0);
});
