// Lines 1 and 2 of the definition of done, for every hostile page shape we know: while a crawl meets the page, /healthz answers
// within a second; the crawl answers by its due time; and the pages beside it are returned. Whether the page itself is read or given
// up is not judged, only that the report names it. Offline. Each shape is 3 MB at most.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createServer } from '../src/server.mjs';

const R = (s, n) => s.repeat(n), seq = (n, f) => Array.from({ length: n }, (_, i) => f(i)).join('');
const A = '<a href=/x>x</a>', page = (b, attrs = '') => `<!doctype html><html><head><title>t</title></head><body${attrs}>${b}</body></html>`;
const XML = '<?xml version="1.0"?>', big = 'lorem ipsum ';
const SHAPES = {
  // 1. depth
  deep_div: () => page(R('<div>', 590_000)),
  deep_behind_comment: () => page('<!--' + R('</div>', 200_000) + '-->' + R('<div>', 300_000)),
  deep_attribute: () => page(R('<div a="</div>">', 180_000)),
  deep_unknown_close_first: () => page(R('</x>', 300_000) + R('<div>', 300_000)),
  deep_unknown_close_last: () => page(R('<div>', 250_000) + R('</x>', 400_000)),
  deep_font: () => page(R('<font>', 480_000)),
  deep_xml: () => [XML + R('<_>', 950_000), 'application/xml'],
  deep_xml_cdata: () => [XML + R('<_><![CDATA[</_>]]>', 150_000), 'application/xml'],
  deep_2500_links: () => page(R('<div>', 2500) + R(A, 150_000)),
  deep_1400_links: () => page(R('<div>', 1400) + R(A, 180_000)),
  deep_1400_towers: () => page(R(R('<div>', 1400) + 'x' + R('</div>', 1400), 190)),
  // 2. elements outside any other
  top_links: () => R(A, 180_000),
  top_br: () => R('<br>', 740_000),
  top_p: () => R('<p>x', 740_000),
  top_titles: () => R('<title>x</title>', 180_000),
  top_doctype_comments: () => '<!doctype html>' + R('<!--c--><p>x</p>', 180_000),
  top_late_html: () => R('<p>x</p>', 170_000) + page('<p>late</p>') + R('<p>x</p>', 170_000),
  top_second_html: () => page('<p>one</p>') + R(A, 90_000) + page('<p>two</p>') + R(A, 90_000),
  top_navs: () => R('<nav></nav>', 130_000) + R('<br>', 370_000),
  // 3. siblings in <body>
  wide_links: () => page(R(A, 180_000)),
  wide_distinct_links: () => page(seq(130_000, i => `<a href=/${i}>x</a>`)),
  wide_navs: () => page(R('<nav>x</nav>', 240_000)),
  wide_scripts: () => page(R('<script>x</script>', 160_000)),
  wide_styles: () => page(R('<style>x</style>', 180_000)),
  wide_noscripts: () => page(R('<noscript>x</noscript>', 130_000)),
  wide_imgs: () => page(R('<img src=a.jpg>', 190_000)),
  wide_vins: () => page(R('<p class=vin>x</p>', 160_000)),
  // The kept siblings decide the cost of a removal, so the order matters: removing from the end helps only the first of these.
  mixed_kept_then_navs: () => page(R('<br>', 370_000) + R('<nav></nav>', 130_000)),
  mixed_navs_then_kept: () => page(R('<nav></nav>', 130_000) + R('<br>', 370_000)),
  mixed_scripts_then_kept: () => page(R('<script></script>', 90_000) + R('<br>', 350_000)),
  mixed_alternating: () => page(R('<nav></nav><br>', 190_000)),
  mixed_alternating_scripts: () => page(R('<script></script><br>', 140_000)),
  // 4. microdata
  scope_body_links: () => page(R(A, 180_000), ' itemscope itemtype="http://schema.org/WebPage"'),
  scope_body_props: () => page(R('<b itemprop=a>x</b>', 150_000), ' itemscope itemtype="http://schema.org/Product"'),
  scope_siblings: () => page(R('<p itemscope>x</p>', 160_000)),
  scope_siblings_in_scope: () => page(R('<p itemscope itemprop=a>x</p>', 100_000), ' itemscope'),
  scope_nested_40_links: () => page(R('<div itemscope>', 40) + R(A, 180_000)),
  scope_nested_40_props: () => page(R('<div itemscope>', 40) + R('<b itemprop=a>x</b>', 150_000)),
  scope_nested_1400_props: () => page(R('<div itemscope>', 1400) + R('<b itemprop=a>x</b>', 140_000)),
  scope_nested_1400_props_each: () => page(R('<div itemscope><b itemprop=a>x</b>', 1400) + R(A, 170_000)),
  scope_nested_as_props: () => page(R('<div itemscope itemprop=a>', 1400) + R('<b itemprop=a>x</b>', 140_000)),
  props_nested_long_text: () => page('<div itemscope itemtype="http://schema.org/Product">' + R('<div itemprop=description>', 1400) + R(big, 240_000)),
  props_nested_wide: () => page('<div itemscope>' + R('<div itemprop=a>', 1400) + R('<i>x</i>', 360_000)),
  // 5. repeated containers, attributes
  bodies: () => '<html>' + R('<body>x</body>', 200_000) + '</html>',
  bodies_two_wide: () => '<html><body>' + R('<nav>x</nav>', 110_000) + '</body><body>' + R(A, 100_000) + '</body></html>',
  mains: () => page(R('<main>x</main>', 200_000)),
  mains_nested: () => page(R('<main>', 1400) + R('<p>x</p>', 360_000)),
  attributes: () => page('<p ' + seq(400_000, i => i.toString(36) + ' ') + '>x</p>'),
  // 6. added: work that grows elsewhere than in the selectors
  table_foster: () => page('<table>' + R('<br>', 740_000)),                                   // parse5 moves each one in front of the table
  formatting_rebuilt: () => page('<p>' + seq(1000, i => `<b id=${i}>`) + '</p>' + R('<p>x</p>', 340_000)),   // parse5 rebuilds all 1,000 <b> in every <p>
  link_utm: () => page('<a href="/?' + seq(200_000, i => `utm_${i}&`) + '">x</a>'),            // keyOf() deletes utm_ parameters one at a time
  base_long: () => page(R('<a href=b>x</a>', 100_000)).replace('<head>', `<head><base href="/${R('a', 1_300_000)}/">`),
};

const TOKEN = 'hostile-pages-token-0123456789', DUE_SECONDS = 60, others = ['/1', '/2', '/3'];
const ok = `<html><head><title>ok</title></head><body><p>${'word '.repeat(300)}</p></body></html>`;

describe('hostile pages', { concurrency: 3 }, () => {
  let site, base;
  before(async () => {
    // /<shape>/bad is the hostile page, every other path below a shape is an ordinary one.
    site = http.createServer((q, r) => {
      const [, name, last] = q.url.split('/'); if (!Object.hasOwn(SHAPES, name)) { r.statusCode = 404; return r.end(); }
      const [body, type = 'text/html'] = last === 'bad' ? [SHAPES[name]()].flat() : [ok]; r.setHeader('content-type', type); r.end(body);
    }).listen(0, '127.0.0.1');
    await once(site, 'listening'); base = `http://127.0.0.1:${site.address().port}`;
  });
  after(() => { site.closeAllConnections(); site.close(); });

  test('no shape was dropped from the list', () => assert.equal(Object.keys(SHAPES).length, 52));

  for (const name of Object.keys(SHAPES)) test(name, { timeout: 120_000 }, async t => {
    const srv = createServer({ env: { CRAWL_TOKEN: TOKEN, CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', CRAWL_STALL_SECONDS: '8' } }).listen(0, '127.0.0.1');
    await once(srv, 'listening'); t.after(() => { srv.closeAllConnections(); srv.close(); });
    const api = `http://127.0.0.1:${srv.address().port}`, at = p => `${base}/${name}${p}`;
    // The server runs in this process, so a freeze can begin while the poll waits. It is counted from when the poll was due.
    let worst = 0, on = true, due = Date.now(); const poll = (async () => { while (on) { const from = due; await (await fetch(api + '/healthz')).text(); worst = Math.max(worst, Date.now() - from); due = Date.now() + 50; await delay(50); } })();
    const from = Date.now();
    const res = await fetch(api + '/v1/crawl', { method: 'POST', headers: { authorization: 'Bearer ' + TOKEN, 'content-type': 'application/json' }, body: JSON.stringify({ mode: 'page', concurrency: 3, answer_seconds: DUE_SECONDS, start_urls: ['/1', '/bad', '/2', '/3'].map(at) }) });
    const out = await res.json(); const took = Date.now() - from; on = false; await poll;
    assert.equal(res.status, 200);
    const read = out.records.map(r => r.url), failed = out.failures.map(f => f.url);
    assert.deepEqual(others.filter(p => !read.includes(at(p))), [], 'ordinary pages missing from the records');
    assert.ok(read.includes(at('/bad')) || failed.includes(at('/bad')), 'the report does not name the hostile page');
    assert.ok(took < DUE_SECONDS * 1000, `the crawl took ${took} ms`);
    assert.ok(worst < 1000, `/healthz took ${worst} ms`);
  });
});
