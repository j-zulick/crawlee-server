// Two mistakes in the report that the first version of the answer time made (PR 70, f0f3440).
import test from 'node:test'; import assert from 'node:assert/strict'; import http from 'node:http';
import { runCrawl, crawlPolicy } from '../src/crawl.mjs';
const listen = (t, handler) => new Promise(r => { const s = http.createServer(handler); t.after(() => { s.closeAllConnections(); s.close(); }); s.listen(0, '127.0.0.1', () => r(`http://127.0.0.1:${s.address().port}`)); });
const spa = '<div id="root"></div><script>1</script>'; const words = 'words '.repeat(300);

for (const answerSecs of [undefined, 60]) test(`a first render that is still running when its page's second try worked is not reported as failed (${answerSecs ? 'answer due' : 'job'})`, async t => {
  let started; const cStarted = new Promise(r => { started = r; });
  let taken = 0; let bothTaken; const full = new Promise(r => { bothTaken = r; });
  const base = await listen(t, async (req, res) => { if (req.url === '/robots.txt') { res.statusCode = 404; return res.end(); } if (req.url === '/c') { await full; started(Date.now()); } res.setHeader('content-type', 'text/html'); res.end(spa); });
  const policy = { ...crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', FIRECRAWL_URL: base, FIRECRAWL_TIMEOUT_MS: '6000' }), handlerSecs: 4 };
  // Two places, taken by /a and /b before /c is answered and until 4.9 s after, however slow the machine. So /c's first render outlasts
  // the page's time (10 s) and is still running when the crawl ends.
  let renders = 0;
  const firecrawlFetcher = (_u, { signal, body }) => {
    const { url } = JSON.parse(body); const n = url.endsWith('/c') ? ++renders : 0; if (!n && ++taken === 2) bothTaken();
    return new Promise(async (resolve, reject) => {
      let timer; signal.addEventListener('abort', () => { clearTimeout(timer); reject(signal.reason); }, { once: true });
      const wait = n === 0 ? await cStarted + 4900 - Date.now() : n === 1 ? 5900 : 100;
      timer = setTimeout(() => resolve(Response.json({ success: true, data: { rawHtml: `<title>r</title><p>${words}`, metadata: { url, statusCode: 200 } } })), wait);
    });
  };
  const out = await runCrawl({ start_urls: ['/a', '/b', '/c'].map(p => base + p), mode: 'page', concurrency: 3 }, policy, { firecrawlFetcher, ...(answerSecs ? { answerBy: Date.now() + answerSecs * 1000 } : {}) });
  assert.equal(renders, 2, 'the page was tried again'); assert.equal(out.records.length, 3);
  assert.deepEqual([out.firecrawl.failures, out.limitations.filter(l => /Firecrawl failed/.test(l)), out.status], [[], [], 'ok']);
});

test('a page given up at the deadline takes back all it had added, the recovered count too', async t => {
  const hang = await listen(t, () => {});   // its robots.txt never answers, so the page that links to it does not finish
  const link = `<a href="${hang}/zz">z</a>`;
  const base = await listen(t, (req, res) => { res.statusCode = 404; if (req.url === '/robots.txt') return res.end(); res.setHeader('content-type', 'text/html'); res.end(link + spa); });
  const firecrawlFetcher = async (_u, { body }) => Response.json({ success: true, data: { rawHtml: `<title>r</title>${link}<p>${words}`, metadata: { url: JSON.parse(body).url, statusCode: 200 } } });
  const out = await runCrawl({ start_urls: [base + '/'], mode: 'crawl' }, crawlPolicy({ CRAWL_ALLOW_PRIVATE_HOSTS: '127.0.0.1', FIRECRAWL_URL: base }), { answerBy: Date.now() + 17_000, firecrawlFetcher });
  assert.deepEqual(out.failures, [{ url: base + '/', error: 'not_finished' }]); assert.equal(out.stats.pages_fetched, 0);
  assert.equal(out.firecrawl.http_failures_recovered, 0);
});
