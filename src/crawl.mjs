// One bounded crawl = one fresh in-memory Crawlee storage. No disk state, no shared queue. A job (src/jobs.mjs) passes a
// `journal`; each finished page is then written to it, and a restarted job replays it and continues (docs/JOBS.md).
import { CheerioCrawler, Configuration, MemoryStorageBackend, ProxyConfiguration, log, LogLevel } from '@crawlee/cheerio';
import { ImpitHttpClient } from '@crawlee/impit-client';
import { ResponseWithUrl } from '@crawlee/http-client';
import { Request as QueuedRequest, KeyValueStore } from '@crawlee/core';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { checkUrl, UrlRefused } from './ssrf.mjs';
import { AddressGuard } from './address-guard.mjs';
import { load } from 'cheerio';
import { extractVehicle, extractGeneric, looksLikeListing } from './extract.mjs';
import { capturePolicy, storeFor, captureResponse } from './capture.mjs';
import { Firecrawl, firecrawlPolicy, looksClientRendered, textUpTo } from './firecrawl.mjs';
import { browserPolicy, loadBrowserKit, PageGuard, GuardProxy, DEVICE_NAMES, NOT_PUBLIC } from './browser.mjs';

log.setLevel(process.env.CRAWL_LOG_LEVEL === 'debug' ? LogLevel.DEBUG : LogLevel.WARNING);

export function crawlPolicy(env = {}) {
  return Object.freeze({
    maxPages: Number(env.CRAWL_MAX_PAGES || 300),
    maxConcurrency: Number(env.CRAWL_MAX_CONCURRENCY || 5),
    maxSeconds: Number(env.CRAWL_MAX_SECONDS || 150),
    maxDepth: 3,
    allowPrivateHosts: new Set(String(env.CRAWL_ALLOW_PRIVATE_HOSTS || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)),
    respectRobots: env.CRAWL_IGNORE_ROBOTS !== 'true',
    proxyUrl: env.CRAWL_PROXY_URL || null,
    userAgent: env.CRAWL_USER_AGENT || (env.CRAWL_IGNORE_ROBOTS === 'true' ? 'crawlee-server/2.0 (+self-hosted)' : 'crawlee-server/2.0 (+self-hosted; respects robots.txt)'),
    firecrawl: firecrawlPolicy(env),
    capture: capturePolicy(env),
    browser: browserPolicy(env),
  });
}

export class BadRequest extends Error { constructor(m) { super(m); this.name = 'BadRequest'; } }

export function validateRequest(body, policy) {
  if (!body || typeof body !== 'object') throw new BadRequest('body_must_be_object');
  const start = Array.isArray(body.start_urls) ? body.start_urls : body.url ? [body.url] : [];
  if (!start.length || start.length > 10 || !start.every(u => typeof u === 'string' && u.length < 2048)) throw new BadRequest('start_urls_1_to_10');
  const mode = body.mode ?? 'crawl';
  if (!['page', 'crawl', 'sitemap', 'map'].includes(mode)) throw new BadRequest('mode_must_be_page_crawl_sitemap_or_map');
  let render = body.render ?? 'auto';
  if (!['auto', 'never', 'always', 'browser'].includes(render)) throw new BadRequest('render_must_be_auto_never_always_or_browser');
  if (render === 'browser' && !policy.browser) throw new BadRequest('browser_not_configured');
  if (body.device !== undefined && render !== 'browser') throw new BadRequest('device_requires_render_browser');
  const device = body.device ?? (render === 'browser' ? 'desktop' : null);
  if (device !== null && !DEVICE_NAMES.includes(device)) throw new BadRequest('device_must_be_desktop_mobile_or_tablet');
  if (!policy.firecrawl) {
    if (render === 'always' || mode === 'map') throw new BadRequest('firecrawl_not_configured');
    if (render !== 'browser') render = 'never';
  }
  if (body.capture !== undefined && typeof body.capture !== 'boolean') throw new BadRequest('capture_must_be_boolean');
  const profile = body.profile ?? 'generic';
  if (!['vehicle', 'generic'].includes(profile)) throw new BadRequest('profile_must_be_vehicle_or_generic');
  const strs = (v, name, max = 20) => { if (v === undefined) return []; if (!Array.isArray(v) || v.length > max || !v.every(s => typeof s === 'string' && s.length < 300)) throw new BadRequest(name + '_invalid'); return v; };
  const selectors = body.selectors ?? {};
  if (typeof selectors !== 'object' || Array.isArray(selectors) || Object.keys(selectors).length > 20 || !Object.values(selectors).every(s => typeof s === 'string' && s.length < 300)) throw new BadRequest('selectors_invalid');
  const int = (v, d, lo, hi) => { const n = v === undefined ? d : Number(v); if (!Number.isInteger(n) || n < lo || n > hi) throw new BadRequest('number_out_of_range'); return n; };
  return {
    start_urls: start, mode, profile, selectors, render, device,
    include: strs(body.include_patterns, 'include_patterns'),
    exclude: strs(body.exclude_patterns, 'exclude_patterns'),
    link_selector: typeof body.link_selector === 'string' && body.link_selector.length < 300 ? body.link_selector : 'a[href]',
    max_pages: int(body.max_pages, 50, 1, policy.maxPages),
    max_depth: int(body.max_depth, 2, 0, policy.maxDepth),
    concurrency: int(body.concurrency, 3, 1, policy.maxConcurrency),
    listings_only: body.listings_only !== false,
    capture: body.capture ?? policy.capture.byDefault,
  };
}

// The sitemap's URLs that pass `keep`, each once, at most `cap`. `maps` is shared by all start URLs of a crawl: the sitemaps
// read to their end, and those known but not read so while there was room for more URLs. An error ends the reading, not the
// crawl: the URLs found so far are kept.
const MAX_SITEMAPS = 10;
// The start tag of a sitemap's root element as [prefix, name]. A comment can name either element, so comments are skipped.
// They end as in HTML, `<!-->` and `--!>` included. If one that never ends seems to hold the root, an index anywhere counts first.
function sitemapRoot(xml) {
  const tag = /<!--|<([\w-]{1,30}:)?(urlset|sitemapindex)\b/gi; const commentEnd = /--!?>/g; let closed = true;
  for (let m; (m = tag.exec(xml));) {
    if (m[0] !== '<!--') return [m[1] ?? '', m[2].toLowerCase()];
    if (!closed) continue;
    commentEnd.lastIndex = tag.lastIndex - 2;   // the dashes of `<!--` can also be those of its end
    if (commentEnd.test(xml)) tag.lastIndex = commentEnd.lastIndex; else closed = false;
  }
  const m = /<([\w-]{1,30}:)?(sitemapindex)\b/i.exec(xml) ?? /<([\w-]{1,30}:)?(urlset)\b/i.exec(xml);
  return m ? [m[1] ?? '', m[2].toLowerCase()] : ['', ''];
}
async function sitemapUrls(startUrl, policy, cap, keep, fetcher = fetch, maps, onError, until) {
  const start = new URL(startUrl); start.hash = ''; const { origin } = start;
  const candidates = new Set([start.pathname.endsWith('.xml') ? start.href : origin + '/sitemap.xml']);   // grows while it is read
  const out = new Map(); const seen = new Set();   // by queue key: /a and /a/ are one page
  const unread = new Set();
  try {
    for (const sm of candidates) {
      if (out.size >= cap || seen.size >= MAX_SITEMAPS) break;
      seen.add(sm); unread.add(sm);
      await checkUrl(sm, policy);
      const res = await fetcher(sm, { redirect: 'manual', signal: AbortSignal.timeout(Math.max(1, Math.min(15_000, until - Date.now()))), headers: { 'user-agent': policy.userAgent } });
      if (!res.ok) continue;
      const text = await textUpTo(res, 15_000_000); const xml = text.slice(0, 5_000_000);
      if (text.length === xml.length && /<([\w-]{1,30}:)?(urlset|sitemapindex|loc)\b/i.test(xml)) { maps.read.add(sm); unread.delete(sm); }   // else cut, packed or no sitemap
      // <loc> without a prefix or with the root element's own; <image:loc> is not a page. No part of the pattern can run past
      // the next `<`, so its time grows with the length of the text only.
      const [prefix, root] = sitemapRoot(xml); const index = root === 'sitemapindex';
      const loc = new RegExp(`<(?:${prefix})?loc>([^<]*)(?:<!\\[CDATA\\[([^<]*?)\\]\\]>\\s*)?</(?:${prefix})?loc\\s*>`, 'gi');
      const locs = [...xml.matchAll(loc)].map(m => (m[2] ?? m[1].replace(/&amp;/g, '&')).trim()).filter(l => l && !/\s/.test(l));
      for (const l of locs) {
        let lu; try { lu = new URL(l); } catch { continue; }
        if (index) lu.hash = '';   // every entry of an index is a sitemap, whatever its name
        if (lu.origin !== origin) { if (index) unread.add(lu.href); continue; }
        if (index) candidates.add(lu.href); else if (keep(lu.href) && !out.has(keyOf(lu.href))) out.set(keyOf(lu.href), lu.href);
        if (out.size >= cap) break;
      }
    }
  } catch (e) { onError(e); }
  // When the page limit is reached first, stats.stopped says so.
  if (out.size < cap) for (const u of [...unread, ...[...candidates].filter(u => !seen.has(u))]) maps.unread.add(u);
  return [...out.values()];
}

const globToRe = g => new RegExp('^' + g.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*\*/g, '\u0000').replace(/\*/g, '[^/?#]*').replace(/\u0000/g, '.*') + '$');

// Aborting a request does not end it inside impit as long as the site has sent no headers, and Crawlee turns impit's own time
// limit off when it passes a signal. A site that never answers then held the connection, and the crawl behind it, for as long
// as it liked. Here impit keeps a limit of its own, longer than any limit used for a request, and the signal is handled here.
const NATIVE_LIMIT_MS = 35_000;
export class LimitedClient extends ImpitHttpClient {
  constructor(limitMs = NATIVE_LIMIT_MS) { super({ timeout: limitMs }); }
  async fetch(request, { signal, ...options } = {}) {
    signal?.throwIfAborted();
    const answer = super.fetch(request, options);
    if (!signal) return answer;
    let onAbort;
    const aborted = new Promise((_, reject) => { onAbort = () => reject(signal.reason); signal.addEventListener('abort', onAbort, { once: true }); });
    try {
      const response = await Promise.race([answer, aborted]);
      return new ResponseWithUrl(response.body?.pipeThrough(new TransformStream(), { signal }) ?? null, response);
    } catch (e) {
      answer.then(late => late.body?.cancel()).catch(() => {});
      throw e;
    } finally { signal.removeEventListener('abort', onAbort); }
  }
}

// A page is read up to this many bytes, unpacked: a small packed page can hold gigabytes.
const MAX_PAGE_BYTES = 25_000_000;
function bounded(response) {
  if (!response.body) return response;
  let size = 0;
  const limit = new TransformStream({ transform(chunk, out) { size += chunk.length; if (size > MAX_PAGE_BYTES) out.error(new Error('page_too_large')); else out.enqueue(chunk); } });
  return new ResponseWithUrl(response.body.pipeThrough(limit), response);
}

// Node keeps an abort signal, with the whole crawl behind it, for as long as it has a listener. Requests here get a signal of
// their own, also for their time limit; release() cuts the links to Crawlee's signals and the timers when the crawl is over,
// and ends what is still downloading: a robots.txt, for example, can outlast the page that asked for it. A page that ran out
// of time can go on to the next robots.txt after that, so later requests are refused.
// With a guard every connection goes through it, except those that CRAWL_PROXY_URL sends to another proxy.
export function releasableClient(client = new LimitedClient(), guard = null) {
  const links = new Set(); let released = false;
  return {
    async sendRequest(request, { signal, timeoutMillis, ...options } = {}) {
      if (released) throw new Error('The crawl is over.');
      signal?.throwIfAborted();
      const own = new AbortController(); const abort = () => own.abort(signal.reason);
      const timer = timeoutMillis && setTimeout(() => own.abort(new DOMException('The operation was aborted due to timeout', 'TimeoutError')), timeoutMillis).unref();
      signal?.addEventListener('abort', abort, { once: true });
      links.add(() => { clearTimeout(timer); signal?.removeEventListener('abort', abort); own.abort(); });
      // Crawlee gives the proxy of a page as an option, and that of robots.txt with the session.
      if (!guard || (options.proxyUrl ?? options.session?.proxyInfo?.url)) return bounded(await client.sendRequest(request, { ...options, signal: own.signal }));
      const from = Date.now(); const proxyUrl = await guard.start(); const host = new URL(request.url).hostname;
      try { return bounded(await client.sendRequest(request, { ...options, proxyUrl, signal: own.signal })); } catch (e) {
        const reason = guard.reasonFor(host, from); if (reason) throw new UrlRefused(reason);
        const why = e?.name === 'ConnectError' && guard.failureOf(host, from); if (why) e.message = `Failed to connect to the server: ${why}`;
        throw e;
      }
    },
    release() { released = true; for (const cut of links) cut(); links.clear(); guard?.close(); },
  };
}

// Crawlee 4 follows up to ten redirects by default. Follow GETs one hop at a time
// so the server's three-hop limit applies before a fourth target is contacted.
function crawlHttpClient(policy, client) {
  return {
    async sendRequest(request, options) {
      if (request.redirect !== 'follow' || request.method !== 'GET') return client.sendRequest(request, options);
      const headers = new Headers(request.headers);
      let url = new URL(request.url);
      for (let hops = 0; ; hops++) {
        const response = await client.sendRequest(new Request(url, { headers, redirect: 'manual' }), options);
        const location = response.headers.get('location');
        if (!location || ![301, 302, 303, 307, 308].includes(response.status)) return response;
        await response.body?.cancel();
        if (hops >= 3) throw new Error('Redirected 3 times. Aborting.');
        const next = await checkUrl(new URL(location, url).href, policy);
        if (next.origin !== url.origin) {
          for (const name of ['authorization', 'proxy-authorization', 'cookie']) headers.delete(name);
        }
        url = next;
      }
    },
  };
}

// Throws UrlRefused, listing every refused start URL, when any of them fails the address guard.
export async function checkStarts(startUrls, policy) {
  const refused = [];
  for (const u of startUrls) { try { await checkUrl(u, policy); } catch (e) { if (!(e instanceof UrlRefused)) throw e; refused.push({ url: u, reason: e.reason }); } }
  if (refused.length) throw Object.assign(new UrlRefused(refused[0].reason), { refused });
}

const keyOf = url => new QueuedRequest({ url }).uniqueKey;

const STOPS = {
  stalled: 'A page hung the crawl, which was stopped; the pages read before are returned.',
  memory: 'The crawl used too much memory and was stopped; the pages read before are returned.',
  report_full: 'The pages read reached 40 MB, the most one answer holds, so the crawl was stopped; the pages read before are returned.',
  crashed: 'The crawl ended unexpectedly; the pages read before are returned.',
  server_stopping: 'The server is restarting, so the crawl was stopped; the pages read before are returned.',
};
const MAX_LINK = 8_000;   // characters
const GRACE_MS = 15_000; const END_MS = 5_000;

// One page must not fill the report: in a record of more than a million characters every text is cut, and the record says so.
const bound = rec => {
  if (JSON.stringify(rec).length <= 1_000_000) return rec;
  const cut = v => (typeof v === 'string' ? v.slice(0, 5_000) : Array.isArray(v) ? v.slice(0, 50).map(cut) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, cut(x)])) : v);
  return Object.assign(rec, cut(rec), { truncated: true });
};

// Journal lines (docs/JOBS.md): one { seeds, cut, over, fx, t } once discovery is done, then one { key, fx, links, cut, t, r } per
// finished page. `cut` holds the keys of links left out for the page limit, `room` their addresses and depths (mode "crawl"
// only), `over` those of the pages found beyond the limit. Drops what cannot be replayed: the first
// damaged line and all after it, because a line leaves out links that an earlier line holds; and a page recorded as a
// duplicate of a listing whose own page never finished. Dropped pages are fetched again.
const isObject = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isName = v => typeof v === 'string' && !(v in Object.prototype);
const FX = {
  add: (group, name, n) => ['run', 'skipped', 'firecrawl', 'browser', 'capture'].includes(group) && isName(name) && Number.isFinite(n),
  failure: isObject, refused: isObject, render_failed: f => isObject(f) && typeof f.outcome === 'string',
  not_stored: (reason, url) => isName(reason) && typeof url === 'string',
  record: (rec, key) => isObject(rec) && (key === null || (typeof key === 'string' && Array.isArray(rec.duplicate_urls))),
  duplicate: (key, url) => typeof key === 'string' && typeof url === 'string',
};
const replayable = l => Array.isArray(l?.fx) && l.fx.every(e => Array.isArray(e) && Object.hasOwn(FX, e[0]) && FX[e[0]](...e.slice(1)));
const listingsIn = fx => fx.filter(e => e[0] === 'record' && e[2]).map(e => e[2]);
const linksOk = links => Array.isArray(links) && links.every(x => Array.isArray(x) && URL.canParse(x[0]) && Number.isInteger(x[1]));
const cutOk = l => (l.cut === undefined || (Array.isArray(l.cut) && l.cut.every(k => typeof k === 'string'))) && (l.room === undefined || linksOk(l.room));
const pageOk = l => typeof l?.key === 'string' && URL.canParse(l.key) && replayable(l) && linksOk(l.links) && cutOk(l);
export function usableLines([seeds, ...rest]) {
  if (!(Array.isArray(seeds?.seeds) && seeds.seeds.every(u => URL.canParse(u)) && cutOk(seeds) && replayable(seeds))) return [];
  const bad = rest.findIndex(l => !pageOk(l)); const pages = bad < 0 ? rest : rest.slice(0, bad);
  const listings = new Set(pages.flatMap(l => listingsIn(l.fx)));
  return [seeds, ...pages.filter(l => l.fx.every(e => e[0] !== 'duplicate' || listings.has(e[1])))];
}

// onPage(key, url) tells which page is being read, onPage(key) that it no longer is. `report` { stopped, open }: read nothing, only
// make the report of a crawl that was stopped from outside, from its journal and the pages that were open then (key -> URL).
export async function runCrawl(reqBody, policy = crawlPolicy(process.env), { fetcher = null, firecrawlFetcher = fetch, clientId = null, journal = null, answerBy = Infinity, after = () => {}, onPage = () => {}, report = null } = {}) {
  const req = validateRequest(reqBody, policy);
  const past = usableLines(journal?.lines ?? []);
  const resumed = past.length > 0;
  const started = Date.now() - Math.max(0, ...past.map(l => l.t || 0));  // a resumed job keeps the time it already used
  const id = journal?.crawlId ?? randomUUID();
  // A caller that waits for the answer gets one by `answerBy`. No page is started in the last GRACE_MS before it, and pages
  // still being read END_MS before it are given up and listed as not_finished. Finding the pages (sitemap, map) may take half
  // of the time. What is still to be cleaned up when the answer goes out is handed to after().
  const stopAt = answerBy - GRACE_MS; const findBy = Date.now() + Math.round((stopAt - Date.now()) / 2);   // AbortSignal.timeout() takes whole numbers only
  let ended = false; let givenUp = 0;
  const over = new AbortController();   // ends Firecrawl renders, also those that wait for a place
  // A resumed job passed this check when it started; every page is checked again before it is fetched.
  if (!resumed && !report) await checkStarts(req.start_urls, policy);
  const hosts = new Set(req.start_urls.map(u => new URL(u).hostname.toLowerCase()));
  const include = req.include.map(globToRe); const exclude = req.exclude.map(globToRe);
  const onSite = u => hosts.has(new URL(u).hostname.toLowerCase());
  const wanted = u => onSite(u) && !exclude.some(r => r.test(u));  // applies to followed links, not start URLs
  const isDetail = u => !include.length || include.some(r => r.test(u));

  const records = []; const failures = []; const refused = []; const byKey = new Map();
  const skippedCounts = {}; const run = { pages: 0, duplicates: 0 }; let stoppedReason = null;
  const fc = new Firecrawl(policy.firecrawl, { fetcher: firecrawlFetcher });
  const fcStats = { rendered: 0, fallback_after_http_failure: 0, failures: [], budget_skips: 0, map_urls: 0 };
  const bStats = { rendered: 0, blocked_requests: 0, blocked_websockets: 0, refused_pages: 0 };
  const cap = { problem: null, stored: 0, notStored: {} };
  let userAgent = past.findLast(l => typeof l.agent === 'string')?.agent ?? null;   // of the browser that read the pages

  // Everything a page adds to the report goes through note(), so a journal can hold it and replay it with the same code.
  const counters = { run, skipped: skippedCounts, firecrawl: fcStats, browser: bStats, capture: cap };
  const apply = {
    add: (group, name, n) => { counters[group][name] = (counters[group][name] || 0) + n; },
    failure: f => failures.push(f),
    refused: f => refused.push(f),
    render_failed: f => fcStats.failures.push(f),
    not_stored: (reason, url) => (cap.notStored[reason] ??= []).push(url),
    record: (rec, key) => { records.push(bound(rec)); if (key) byKey.set(key, rec); },
    duplicate: (key, url) => { run.duplicates++; byKey.get(key).duplicate_urls.push(url); },
  };
  // What the page being handled has added so far. `links` maps each link it queued to { url, times }: Crawlee refuses links
  // one by one (page limit, robots.txt), and only links it accepted at least once belong in the journal.
  const current = new AsyncLocalStorage();
  const newPage = () => ({ fx: [], links: new Map(), cut: new Set(), counted: false });
  // The fewest clicks each URL was found at. A page can be linked again by a shorter path while it is still in the queue.
  const depths = new Map();
  for (const [u, d] of past.flatMap(l => l.links ?? [])) depths.set(keyOf(u), Math.min(d, depths.get(keyOf(u)) ?? d));
  const savedLinks = new Map(depths);   // the depth the journal holds for each link
  // A key is a tidied address. The report names a page as the caller, the sitemap or the link did: the first spelling is kept.
  const spelled = new Map(); const spell = url => { const key = keyOf(url); if (!spelled.has(key)) spelled.set(key, url); return key; };
  for (const u of [...req.start_urls, ...past.slice(0, 1).flatMap(l => [...l.seeds, ...(linksOk(l.over) ? l.over.map(([x]) => x) : [])]), ...past.flatMap(l => [...(l.links ?? []), ...(l.room ?? [])].map(([x]) => x))]) spell(u);
  const savedListings = new Set(past.flatMap(l => listingsIn(l.fx)));
  // Pages the page limit left out: `cut` holds every link or seed skipped for it, `reached` every page that was tried. A menu
  // repeats links to pages that are being fetched or done, and Crawlee skips those for the limit too.
  const cut = new Set(past.flatMap(l => l.cut ?? [])); const savedCut = new Set(cut);
  const reached = new Set(past.slice(1).map(l => l.key));
  // For the account of every known page at the end: `settled` pages are done, and what became of them is known. `troubles` holds
  // the last error of a page that is to be tried again.
  const settled = new Set(reached); const troubles = new Map();
  // The address of each left-out link, for giveRoom() below. Its depth is in `depths`, always the smallest one known.
  const spare = new Map();
  const leaveOut = (key, url, depth) => { cut.add(key); if (req.mode !== 'crawl') return; if (!spare.has(key)) spare.set(key, url); if (!(depths.get(key) <= depth)) depths.set(key, depth); };
  for (const [u, d] of past.flatMap(l => l.room ?? [])) leaveOut(keyOf(u), u, d);
  const roomFor = keys => { const room = keys.filter(k => spare.has(k)).map(k => [spare.get(k), depths.get(k)]); return room.length ? { room } : {}; };
  // Enough left-out links to outnumber the pages a job can still try; more would only make the journal large.
  const named = new Set(cut); const maxNamed = req.max_pages + 1000;
  // `current` holds { page, late }. A try that ran out of time goes on in the background; the page is tried again, so what the
  // late one adds is dropped. Only its Firecrawl renders count, because they were made.
  const note = (type, ...args) => {
    if (ended) return;
    const now = current.getStore();
    if (now?.late && type !== 'render_failed' && !(type === 'add' && args[0] === 'firecrawl' && args[1] === 'rendered')) return;
    apply[type](...args); now?.page.fx.push([type, ...args]);
  };
  const countPage = () => { const { page, late } = current.getStore(); if (!late && !page.counted) { page.counted = true; note('add', 'run', 'pages', 1); } };
  let lateShortcut = past.some(l => l.shortcut);
  const keys = new Map();   // a menu repeats the same links on every page
  const queued = (url, depth) => {
    let key = keys.get(url); if (!key) keys.set(url, key = spell(url));
    const known = depths.get(key); const nearer = known !== undefined && depth < known;
    if (known === undefined || nearer) depths.set(key, depth);
    // Only a page that got its room late can shorten the path to a page that was fetched without following its links.
    if (nearer && reached.has(key) && known >= req.max_depth) lateShortcut = true;
    if (!journal) return;
    const { links } = current.getStore().page;
    if (links.has(key)) links.get(key).times++; else links.set(key, { url, times: 1 });
    if (nearer) links.get(key).nearer = true;   // saved also when Crawlee skips the link for the page limit
  };
  // enqueueLinks() marks links so that Crawlee skips one that redirects to another host, at no cost to the page limit. Links
  // queued another way get the same mark, except where a redirect from one start host to another is followed: with several
  // start hosts and Firecrawl. In browser mode such a page is loaded, and counts.
  const markLinks = req.mode === 'crawl' && req.render !== 'browser' && (hosts.size === 1 || req.render === 'never' || !fc.enabled);
  const linkTo = url => ({ url, ...(markLinks && depths.get(keyOf(url)) > 0 ? { enqueueStrategy: 'same-hostname' } : {}) });
  const depthOf = request => depths.get(request.uniqueKey) ?? 0;
  let runStarted = null; const ranBefore = Math.max(0, ...past.map(l => l.r || 0));
  const save = async (line, store) => {
    if (!journal) return;
    // A record is saved without its duplicate URLs: each duplicate's own page adds its URL again on replay.
    const fx = store.fx.map(e => (e[0] === 'record' && e[1].duplicate_urls ? ['record', { ...e[1], duplicate_urls: [] }, e[2]] : e));
    await journal.append({ ...line, ...(userAgent ? { agent: userAgent } : {}), fx, t: Date.now() - started, r: ranBefore + (runStarted ? Date.now() - runStarted : 0) });
  };
  // Handlers run inside perPage(). What a failed attempt added stays with the page until it finishes, as in the report.
  const open = new Map();
  let endPages; const pagesEnded = new Promise((_, reject) => { endPages = () => reject(new Error('The answer was due.')); }); pagesEnded.catch(() => {});
  const perPage = (handler, limitSecs) => async (ctx, ...rest) => {
    if (ended) return;
    const key = ctx.request.uniqueKey;
    if (!open.has(key)) open.set(key, newPage());
    const store = open.get(key); const attempt = { page: store, late: false }; let timer;
    const work = current.run(attempt, () => handler(ctx, ...rest));
    try {
      await Promise.race([work, pagesEnded, ...(limitSecs ? [new Promise((_, reject) => { timer = setTimeout(() => { attempt.late = true; reject(new Error(`requestHandler timed out after ${limitSecs} seconds`)); }, limitSecs * 1000); })] : [])]);
    } catch (e) { attempt.late = true; work.catch(() => {}); throw e; } finally { clearTimeout(timer); }
    settled.add(key);
    if (!journal) { open.delete(key); inFlight.delete(key); return; }
    open.delete(key);
    // A link already in a saved line is not saved again, or every page would repeat the site's menu.
    const links = [...store.links].filter(([k, l]) => (l.times > 0 || l.nearer) && !(savedLinks.get(k) <= depths.get(k))).map(([k, l]) => [l.url, depths.get(k)]);
    const left = [...store.cut].filter(k => !savedCut.has(k)).filter(k => named.has(k) || (named.size < maxNamed && named.add(k)));
    // Lines are written in the order of these calls, so what this line holds counts as saved before it is on disk.
    for (const k of listingsIn(store.fx)) savedListings.add(k);
    // The line of a duplicate can be dropped as long as its listing has no line, so what it holds is then saved again.
    if (store.fx.every(e => e[0] !== 'duplicate' || savedListings.has(e[1]))) { for (const [u, d] of links) savedLinks.set(keyOf(u), d); for (const k of left) savedCut.add(k); }
    await save({ key, links, ...(left.length ? { cut: left, ...roomFor(left) } : {}), ...(lateShortcut ? { shortcut: true } : {}) }, store);
    inFlight.delete(key);
  };
  // Replay: a duplicate can be saved before the listing it repeats, so duplicates go last. Replayed on copies, because a
  // duplicate adds its URL to the record and the journal must keep the record without it.
  const replay = structuredClone(past.flatMap(l => l.fx));
  for (const [type, ...args] of [...replay.filter(e => e[0] !== 'duplicate'), ...replay.filter(e => e[0] === 'duplicate')]) apply[type](...args);
  // A journal started by 2.5.1 or older counts the links left out but does not name them; its first line has no `cut`.
  const oldJournal = resumed && !past[0].cut;
  if (journal?.lines.length) await journal.replace(past);   // also when nothing is usable: new lines must not follow damaged ones

  // Fetch one page through Firecrawl's browser. Returns { $, finalUrl } or null (and records why).
  const render = async url => {
    if (fcStats.rendered + fcStats.failures.length >= policy.firecrawl.maxRendersPerCrawl) { note('add', 'firecrawl', 'budget_skips', 1); return null; }
    const r = await fc.scrapeHtml(url, { signal: over.signal });
    // Clean-up ends renders that nobody waits for any more; that is not a failed render.
    if (!r.ok) { if (!over.signal.aborted) note('render_failed', { url, outcome: r.outcome }); return null; }
    let finalUrl = r.final_url || url;
    try { await checkUrl(finalUrl, policy); } catch (e) { note('refused', { url: finalUrl, reason: e instanceof UrlRefused ? e.reason : 'invalid_url' }); return null; }
    if (!onSite(finalUrl)) { note('refused', { url: finalUrl, reason: 'redirected_off_site' }); return null; }
    note('add', 'firecrawl', 'rendered', 1);
    // The rendered HTML that extraction uses is what gets captured (as UTF-8), marked as rendered.
    const source = req.capture ? { bytes: Buffer.from(r.html, 'utf8'), url: finalUrl, requested_url: url, fetched_at: new Date(), http_status: r.status_code, content_type: 'text/html; charset=utf-8', rendered: true } : null;
    return { $: load(r.html), finalUrl, source };
  };
  // The addresses a page links to, each once: a page can repeat a link thousands of times.
  const hrefsFrom = ($, pageUrl) => {
    const texts = new Set(); $(req.link_selector).each((_, el) => { const h = el.attribs?.href; if (h) texts.add(h); });
    let base = pageUrl; const given = $('base').attr('href'); if (given && URL.canParse(given, pageUrl)) base = new URL(given, pageUrl).href;
    const out = new Set(); let long = 0;
    for (const h of texts) {
      if (h.length > MAX_LINK) { long++; continue; }
      if (!URL.canParse(h, base)) continue;
      const u = new URL(h, base); u.hash = ''; if (['http:', 'https:'].includes(u.protocol)) out.add(u.href);
    }
    if (long) note('add', 'skipped', 'too_long', long);
    return [...out];
  };
  const linksFrom = ($, pageUrl) => hrefsFrom($, pageUrl).filter(wanted);
  // Captures are stored for pages that yield a record. Problems never fail the crawl; they become limitations.
  const store = req.capture ? storeFor(policy.capture) : null;
  if (store) cap.problem = await store.problem() ?? (cap.notStored.write_failed || cap.notStored.unavailable ? 'capture_write_failed' : null);
  const capture = async (source, via, recovered) => {
    if (!store || !source) return {};
    const miss = reason => { note('not_stored', reason, source.url); return {}; };
    if (cap.problem) return miss('unavailable');
    const w = await store.write(source.bytes, {
      url: source.url, requested_url: source.requested_url, fetched_at: source.fetched_at.toISOString(), http_status: source.http_status,
      content_type: source.content_type, fetch_method: via, rendered: source.rendered, recovered, client_id: clientId, crawl_id: id,
      ...(source.device ? { device: source.device, user_agent: source.user_agent } : {}),
    });
    if (!w.ok) { if (w.reason === 'write_failed') cap.problem = 'capture_write_failed'; return miss(w.reason); }
    note('add', 'capture', 'stored', 1);
    return { capture_id: w.meta.capture_id, sha256: w.meta.sha256, fetched_at: w.meta.fetched_at };
  };
  // Extraction shared by both fetch paths; `via` records how the page was fetched.
  const emit = async ($, finalUrl, via, source, recovered = false) => {
    if (current.getStore().late) return;
    const out = extract($, finalUrl, via);
    const { page } = current.getStore();
    if (recovered && !page.recovered) { page.recovered = true; note('add', 'firecrawl', 'fallback_after_http_failure', 1); }
    if (!out) return;
    const saved = await capture(source, via, recovered); if (!ended) Object.assign(out, saved);
  };
  const extract = ($, finalUrl, via) => {
    if (include.length && !isDetail(finalUrl)) return null; // index / navigation page: follow links, emit nothing
    if (req.profile === 'vehicle') {
      const rec = extractVehicle($, finalUrl, { selectors: req.selectors });
      if (req.listings_only && !looksLikeListing(rec)) return null;
      const key = rec.vin || finalUrl;
      if (byKey.has(key)) { note('duplicate', key, finalUrl); return null; }
      const out = { ...rec, fetched_via: via, ...(via === 'browser' ? { device: req.device } : {}), duplicate_urls: [] }; note('record', out, key); return out;
    }
    const out = { ...extractGeneric($, finalUrl, { fields: req.selectors }), fetched_via: via, ...(via === 'browser' ? { device: req.device } : {}) }; note('record', out, null); return out;
  };
  // render=auto: re-fetch through Firecrawl when the HTML looks JavaScript-built, or when a page that should be a
  // listing (matches include_patterns) yields no listing from the plain HTML.
  const needsRender = ($, finalUrl) => {
    if (req.render === 'always') return true;
    if (req.render !== 'auto') return false;   // 'never' and 'browser' (the browser already rendered it)
    if (looksClientRendered($)) return true;
    if (req.profile === 'vehicle' && include.length && isDetail(finalUrl)) return !looksLikeListing(extractVehicle($, finalUrl, { selectors: req.selectors }));
    return false;
  };

  const configuration = new Configuration({ persistStorage: false, purgeOnStart: true, availableMemoryRatio: 0.5 });
  const storage = { configuration, storageBackend: new MemoryStorageBackend() };
  // See queue.fetchNextRequest below: pages that hold a place, pages not started yet, and pages being fetched.
  const places = new Set(); const held = new Map(); const inFlight = new Map();   // inFlight: key -> URL
  const onSkippedRequest = async ({ request, reason }) => {
    const count = () => {
      if (['filters', 'depth', 'limit', 'enqueueLimit'].includes(reason)) note('add', 'skipped', reason, 1);
      else note('refused', { url: request.url, reason: 'skipped_' + reason });
    };
    const store = current.getStore()?.page;
    if (reason === 'limit') { const k = request.uniqueKey ?? keyOf(request.url); leaveOut(k, request.url, depths.get(k) ?? 0); store?.cut.add(k); }
    if (reason !== 'limit') settled.add(request.uniqueKey ?? keyOf(request.url));
    if (store) {
      const link = store.links.get(keyOf(request.url));
      if (link && reason === 'limit') link.times--; else if (link) { link.times = 0; link.nearer = false; }
      return count();
    }
    // Outside a page handler: a queued page that robots.txt disallows. It is settled here and never reaches a handler.
    const own = newPage();
    current.run({ page: own }, count);
    const key = request.uniqueKey ?? keyOf(request.url);
    // Crawlee does not count a queued page that robots.txt disallows or that redirects to another host, so its place goes to
    // a held page. Links can also have been left out while it took up room, so one of those is queued instead.
    const free = ['robotsTxt', 'redirect'].includes(reason) && places.delete(key);
    let next = free ? await giveRoom() : null;
    await save({ key, skipped: true, links: next ? [next] : [] }, own);
    // While that line was being written this page still took up room, so a link can have been left out only then.
    if (free && !next && (next = await giveRoom())) await save({ key, skipped: true, links: [next] }, newPage());
    if (next) await queue.addRequests([linkTo(next[0])]);
    if (['robotsTxt', 'redirect'].includes(reason)) inFlight.delete(key);
  };
  // Takes the left-out link nearest to a start URL that was not queued since: [url, depth], or null.
  const given = new Set();
  const giveRoom = async () => {
    await holdQueued(); let best = null;
    for (const k of spare.keys()) if (!reached.has(k) && !held.has(k) && !given.has(k) && (!best || depths.get(k) < depths.get(best))) best = k;
    if (!best) return null;
    const next = [spare.get(best), depths.get(best)]; given.add(best); savedLinks.set(best, next[1]); return next;
  };
  // Crawlee counts pages per run, so a resumed job gets what is left. Pages skipped by robots.txt never counted.
  const pagesLeft = req.max_pages - new Set(past.slice(1).filter(l => !l.skipped).map(l => l.key)).size;
  let seeds = req.start_urls;
  const keep = u => wanted(u) && isDetail(u); let unlisted = false;
  let mapFellBackToStarts = false; let unreadSitemaps = 0;
  // The names being looked up, so that a page that ran out of time meanwhile can say so. A quick one belongs to another page.
  const lookups = new Set(); const looking = { ...policy, resolver: async (host, ...more) => { const one = { host, since: Date.now() }; lookups.add(one); try { return await (policy.resolver ?? lookup)(host, ...more); } finally { lookups.delete(one); } } };
  const httpClient = releasableClient(undefined, new AddressGuard(looking));   // for everything but Firecrawl and the browser's own pages
  fetcher ??= (url, { signal, ...init }) => httpClient.sendRequest(new Request(url, init), { signal });
  const discover = async () => {
    if (req.mode === 'sitemap') {
      const fromMap = [];
      const maps = { read: new Set(), unread: new Set() };
      for (const s of req.start_urls) fromMap.push(...await sitemapUrls(s, policy, req.max_pages + 1, keep, fetcher, maps, e => note('failure', { url: s, error: e instanceof UrlRefused ? e.reason : 'sitemap_unavailable' }), findBy));
      unreadSitemaps = [...maps.unread].filter(u => !maps.read.has(u)).length;
      seeds = fromMap;
      if (!seeds.length) seeds = req.start_urls;
    } else if (req.mode === 'map') {
      const found = [];
      for (const s of req.start_urls) {
        const left = findBy - Date.now();
        const r = left <= 0 ? { ok: false, outcome: 'timeout' } : await fc.map(s, { limit: Math.min(req.max_pages * 4, 1000), ...(left < policy.firecrawl.timeoutMs ? { signal: AbortSignal.timeout(left) } : {}) });
        if (r.ok) found.push(...r.links); else note('render_failed', { url: s, outcome: 'map_' + r.outcome });
      }
      note('add', 'firecrawl', 'map_urls', found.length);
      seeds = found.filter(keep);
      if (!seeds.length) {
        seeds = req.start_urls;
        mapFellBackToStarts = true;
      }
    }
  };
  if (resumed) { seeds = past[0].seeds; mapFellBackToStarts = !!past[0].starts; unreadSitemaps = Number(past[0].unread) || 0; }
  else if (report) unlisted = ['sitemap', 'map'].includes(req.mode);   // stopped before it knew its pages: only the start pages are known
  else {
    const found = newPage();
    await current.run({ page: found }, discover);
    const unique = new Set(); seeds = seeds.filter(u => { const k = spell(u); return !unique.has(k) && unique.add(k); });
    const over = seeds.splice(req.max_pages); const left = over.map(keyOf);
    for (const u of over) leaveOut(keyOf(u), u, 0);
    if (left.length) unreadSitemaps = 0;   // the page limit was reached first, stats.stopped says so
    await save({ seeds, cut: left, ...(over.length ? { over: over.map(u => [u, 0]) } : {}), ...roomFor(left), starts: mapFellBackToStarts, ...(unreadSitemaps ? { unread: unreadSitemaps } : {}) }, found);
  }

  if (report) {
    for (const [key, url] of report.open) { reached.add(key); settled.add(key); failures.unshift({ url, error: 'not_finished' }); givenUp++; }
    stoppedReason = report.stopped;
    return result();
  }

  // perPage() ends a page at this limit, so Crawlee's own is only a backstop. A Firecrawl render gets its time on top.
  const handlerSecs = (policy.handlerSecs ?? 30) + (req.render === 'browser' ? policy.browser.navigationTimeoutSecs : fc.enabled && req.render !== 'never' ? Math.ceil(policy.firecrawl.timeoutMs / 1000) : 0);
  const messageOf = error => (error instanceof UrlRefused ? error.reason : String(error?.message || error).split('\n')[0].slice(0, 160));
  const retryLater = ({ request }, error) => { troubles.set(request.uniqueKey, { url: request.url, error: messageOf(error) }); onPage(request.uniqueKey); };
  // render=browser: the same queue, limits, robots.txt and extraction, fetched by Chromium as the chosen device.
  let guardProxy = null;
  const browserCrawler = async () => {
    guardProxy = new GuardProxy(policy);
    const kit = await loadBrowserKit(policy.browser, req.device, await guardProxy.start());
    userAgent = kit.userAgent;
    const guards = new WeakMap();
    return new kit.PlaywrightCrawler({
      ...kit.crawlerOptions,
      ...storage,
      httpClient,   // for robots.txt; pages are fetched by Chromium
      maxRequestsPerCrawl: Math.max(1, pagesLeft),
      maxConcurrency: Math.min(req.concurrency, policy.browser.maxConcurrency),
      maxRequestRetries: 1,
      requestHandlerTimeoutSecs: handlerSecs + 10,
      respectRobotsTxtFile: policy.respectRobots,
      // No proxyConfiguration here: Crawlee would replace the guard proxy. CRAWL_PROXY_URL is chained behind it instead.
      onSkippedRequest,
      preNavigationHooks: [async ({ request, page, gotoOptions }) => {
        await checkUrl(request.url, policy);
        request.userData.guardFrom = Date.now();
        const guard = new PageGuard(policy); guards.set(page, guard); await guard.attach(page);
        gotoOptions.waitUntil = 'load';
      }],
      requestHandler: perPage(async ({ request, page, response, addRequests }) => {
        const guard = guards.get(page);
        if (policy.browser.settleMs) await page.waitForLoadState('networkidle', { timeout: policy.browser.settleMs }).catch(() => {});
        note('add', 'browser', 'blocked_requests', guard.blocked.length); note('add', 'browser', 'blocked_websockets', guard.websockets);
        const verdict = await guard.verify(page, response);
        if (!verdict.ok) { note('add', 'browser', 'refused_pages', 1); note('refused', { url: request.url, reason: verdict.reason }); return; }
        const finalUrl = page.url();
        const depth = depthOf(request);
        if (!onSite(finalUrl)) { note('refused', { url: finalUrl, reason: 'redirected_off_site' }); return; }
        if (depth > 0 && !wanted(finalUrl)) { note('refused', { url: finalUrl, reason: 'excluded_after_redirect' }); return; }
        const status = response?.status() ?? null;
        const type = String(response?.headers()?.['content-type'] || '');
        if (status >= 400) { note('failure', { url: finalUrl, error: `http_${status}` }); return; }
        if (type && !/html|xml/i.test(type)) { note('failure', { url: finalUrl, error: 'non_html' }); return; }
        const html = await page.content();
        countPage(); note('add', 'browser', 'rendered', 1);
        const $ = load(html);
        // The rendered DOM that extraction uses is what gets captured (as UTF-8), with the device and user agent.
        const source = req.capture ? { bytes: Buffer.from(html, 'utf8'), url: finalUrl, requested_url: request.url, fetched_at: new Date(), http_status: status, content_type: 'text/html; charset=utf-8', rendered: true, device: req.device, user_agent: userAgent } : null;
        if (req.mode === 'crawl' && depth < req.max_depth) {
          const urls = linksFrom($, finalUrl);
          for (const u of urls) queued(u, depth + 1);
          if (urls.length) await addRequests(urls);
        }
        await emit($, finalUrl, 'browser', source);
      }, handlerSecs),
      errorHandler: retryLater,
      failedRequestHandler: perPage(async ({ request }, error) => {
        if (error instanceof UrlRefused) { note('failure', { url: request.url, error: error.reason }); return; }
        // The guard proxy refused a connection while this page loaded (a redirect to a private address, for example).
        const since = request.userData.guardFrom ?? 0;
        if (guardProxy?.blocked.some(b => b.at >= since && NOT_PUBLIC.has(b.reason)) && /ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY|ERR_EMPTY_RESPONSE|ERR_INVALID_RESPONSE|ERR_HTTP_RESPONSE_CODE_FAILURE|403/.test(String(error?.message))) {
          note('add', 'browser', 'refused_pages', 1); note('refused', { url: request.url, reason: 'non_public_hop' }); return;
        }
        note('failure', { url: request.url, error: String(error?.message || error).split('\n')[0].slice(0, 160) });
      }),
    });
  };

  const crawler = req.render === 'browser' ? await browserCrawler() : new CheerioCrawler({
    ...storage,
    maxRequestsPerCrawl: Math.max(1, pagesLeft),
    maxConcurrency: req.concurrency,
    maxRequestRetries: 1,
    requestHandlerTimeoutSecs: handlerSecs + 10,
    navigationTimeoutSecs: 20,
    httpClient: crawlHttpClient(looking, httpClient),
    respectRobotsTxtFile: policy.respectRobots,
    ...(policy.proxyUrl ? { proxyConfiguration: new ProxyConfiguration({ proxyUrls: [policy.proxyUrl] }) } : {}),
    onSkippedRequest,
    additionalMimeTypes: ['application/xhtml+xml'],
    preNavigationHooks: [async ({ request }) => {
      request.userData.triedAt = Date.now();
      await checkUrl(request.url, looking);
      request.headers['user-agent'] = policy.userAgent;
    }],
    postNavigationHooks: store ? [captureResponse(policy.capture.maxBytes)] : [],
    requestHandler: perPage(async ({ request, $, body, response, contentType, raw, enqueueLinks, addRequests }) => {
      const finalUrl = request.loadedUrl || request.url;
      if (finalUrl !== request.url) await checkUrl(finalUrl, policy);
      const depth = depthOf(request);
      if (!onSite(finalUrl)) { note('refused', { url: finalUrl, reason: 'redirected_off_site' }); return; }
      if (depth > 0 && !wanted(finalUrl)) { note('refused', { url: finalUrl, reason: 'excluded_after_redirect' }); return; }
      // Crawlee 4 also creates a Cheerio $ for JSON. Only extract HTML and XML.
      const httpError = response?.status >= 400 ? `http_${response.status}` : null;
      if (!['text/html', 'application/xhtml+xml', 'text/xml', 'application/xml'].includes(contentType.type)) {
        note('failure', { url: finalUrl, error: httpError ?? 'non_html' });
        return;
      }
      // Crawlee throws for 5xx, 401, 403 and 429, but hands over a 404 or 410 like any page. Its HTML is an error page, not
      // a record. Firecrawl can still get the real page where plain HTTP could not.
      // The fast parser adds no <body> to a page that leaves it out, which HTML allows. Such a page is parsed like a browser does.
      if (/html/.test(contentType.type) && !$('body').length) $ = load(body);
      const rendered = needsRender($, finalUrl) ? await render(finalUrl) : null;
      if (httpError && !rendered) { note('failure', { url: finalUrl, error: httpError }); return; }
      countPage();
      let page$ = $, pageUrl = finalUrl, via = 'http', source = null;
      if (rendered) { page$ = rendered.$; pageUrl = rendered.finalUrl; via = 'firecrawl'; source = rendered.source; }
      else if (req.capture && raw) {
        if (raw.over) note('not_stored', 'too_large', finalUrl);
        else source = { bytes: Buffer.concat(raw.chunks), url: finalUrl, requested_url: request.url, fetched_at: raw.finishedAt || new Date(), http_status: response.status, content_type: response.headers.get('content-type') || null, rendered: false };
      }
      if (req.mode === 'crawl' && depth < req.max_depth) {
        if (via === 'http') {
          const urls = hrefsFrom(page$, pageUrl);
          if (urls.length) await enqueueLinks({
            urls, strategy: 'same-hostname',
            transformRequestFunction: r => { if (!wanted(r.url)) return false; queued(r.url, depth + 1); return r; },
          });
        } else {
          const urls = linksFrom(page$, pageUrl);
          for (const u of urls) queued(u, depth + 1);
          if (urls.length) await addRequests(urls, markLinks ? { strategy: 'same-hostname' } : {});
        }
      }
      await emit(page$, pageUrl, via, source, !!httpError);
    }, handlerSecs),
    errorHandler: retryLater,
    failedRequestHandler: perPage(async ({ request }, error) => {
      let reason = error instanceof UrlRefused ? error.reason : String(error?.message || error).slice(0, 160);
      if (reason === 'Navigation timed out after 20 seconds.' && [...lookups].some(l => l.host === new URL(request.url).hostname && l.since >= request.userData.triedAt && Date.now() - l.since > 1000)) reason = 'Navigation timed out after 20 seconds: the name lookup took too long';
      // Plain HTTP failed (blocked, 403, timeout): try the same URL through Firecrawl before giving up.
      // An error in here would end the whole crawl. HTML that Firecrawl returned but that can't be read (nested too deeply, for
      // example) fails only this page.
      if (!(error instanceof UrlRefused) && req.render !== 'never') try {
        const r = await render(request.url);
        if (r) {
          countPage();
          const depth = depthOf(request);
          if (req.mode === 'crawl' && depth < req.max_depth) {
            const urls = linksFrom(r.$, r.finalUrl);
            for (const u of urls) queued(u, depth + 1);
            if (urls.length) await queue.addRequests(urls.map(linkTo));
          }
          await emit(r.$, r.finalUrl, 'firecrawl', r.source, true);
          return;
        }
      } catch (e) { console.error('firecrawl_page_unreadable', JSON.stringify(String(e?.message || e).slice(0, 160))); }
      note('failure', { url: request.url, error: reason });
    }),
  });

  // Open the queue inside the crawler's isolated storage and event configuration.
  const queue = await crawler.getRequestManager();
  // Crawlee sleeps a second between batches of links, to spare a remote queue. Near the page limit a batch can be a single
  // link, so a page whose menu is already queued took a second or more. This queue is in memory and needs no pause.
  const addBatched = queue.addRequestsBatched.bind(queue);
  queue.addRequestsBatched = (requests, options) => addBatched(requests, { ...options, waitBetweenBatchesMillis: 0 });
  // Crawlee stops at its page limit by counting finished pages, so with more links queued than pages left (a resumed job,
  // links from a page recovered through Firecrawl) the pages in flight took the crawl over max_pages. Here a page takes a
  // place when it is fetched from the queue; a retry keeps the place it has.
  // A page's links are followed only up to max_depth, so its depth must be final before it is fetched: a slow page could still
  // link to it by a shorter path. That takes an unfinished page two or more levels up, so only then a page has to wait.
  const fetchNext = queue.fetchNextRequest.bind(queue);
  const startable = () => {
    let top = Infinity;
    for (const keys of [held.keys(), inFlight.keys()]) for (const k of keys) top = Math.min(top, depths.get(k) ?? 0);
    for (const [key, request] of held) if (places.has(key) || (places.size < Math.max(1, pagesLeft) && (depths.get(key) ?? 0) <= top + 1)) return request;
    return null;
  };
  const holdQueued = async options => { for (let r; (r = await fetchNext(options));) { inFlight.delete(r.uniqueKey); held.set(r.uniqueKey, r); } };   // a retry comes back here
  queue.fetchNextRequest = async options => {
    await holdQueued(options);
    const next = startable(); if (!next) return null;
    const key = next.uniqueKey; held.delete(key); inFlight.set(key, next.url); places.add(key); reached.add(key); onPage(key, next.url);
    return next;
  };
  // Crawlee looks for work when a page finishes. Its queue does not count held pages as work.
  const readiness = queue.checkReadiness.bind(queue);
  queue.checkReadiness = async (...args) => (startable() ? { status: 'ready' } : readiness(...args));
  // A resumed job marks its finished pages as handled, so a link to one of them is not fetched again.
  const done = new Set(past.slice(1).map(l => l.key));
  if (done.size) await queue.addRequests([...done].map(key => Object.assign(new QueuedRequest({ url: key, uniqueKey: key }), { handledAt: new Date().toISOString() })));
  let todo = [...seeds.map(u => [u, 0]), ...past.slice(1).flatMap(l => l.links)].filter(([u]) => !done.has(keyOf(u)));
  // Crawlee asks a host for its robots.txt before the page's own address check. In a new crawl the start URLs were checked
  // by then; after a restart the settings, DNS or journal may have changed, so every URL is checked before it is queued.
  if (resumed) {
    const verdicts = new Map(); const allowed = []; const refusedNow = new Set();
    const refusal = async u => {
      const { protocol, username, password, host } = new URL(u); const origin = JSON.stringify([protocol, username, password, host]);
      if (!verdicts.has(origin)) {
        const check = () => checkUrl(u, policy).then(() => null, e => { if (e instanceof UrlRefused) return e.reason; throw e; });
        let verdict = await check();
        // Right after a reboot DNS can take a few seconds to answer. Without this wait every page left would be lost.
        for (let i = 0; verdict === 'dns_failed' && i < 5; i++) { await new Promise(r => setTimeout(r, policy.dnsRetryMs ?? 3000)); verdict = await check(); }
        verdicts.set(origin, verdict);
      }
      return verdicts.get(origin);
    };
    for (const [u] of todo) {
      const error = await refusal(u); if (!error) { allowed.push([u]); continue; }
      if (refusedNow.has(keyOf(u))) continue;
      refusedNow.add(keyOf(u)); settled.add(keyOf(u)); reached.add(keyOf(u));
      const own = newPage(); current.run({ page: own }, () => note('failure', { url: u, error }));
      await save({ key: keyOf(u), links: [] }, own);
    }
    todo = allowed;
    for (const [k, u] of spare) if (await refusal(u)) spare.delete(k);
  }
  for (const u of seeds) depths.set(keyOf(u), 0);
  await queue.addRequests(todo.map(([url]) => linkTo(url)));
  const leftMs = Math.min(policy.maxSeconds * 1000 - ranBefore, stopAt - Date.now());
  if (leftMs <= 0) stoppedReason = 'time_budget';
  let timer; let endTimer;
  const cleanUp = async () => {
    over.abort();
    await crawler.destroy();
    await queue.drop().catch(() => {});
    // Crawlee also keeps this crawl's key-value store in a global cache until it is dropped.
    await KeyValueStore.open(null, storage).then(kv => kv.drop()).catch(() => {});
    httpClient.release();
    if (guardProxy) {
      await crawler.browserPool.destroy();
      bStats.blocked_connections = guardProxy.blocked.length;
      await guardProxy.close();
    }
  };
  const giveUp = () => {
    const unfinished = [];
    // A page that has its result was read; only its capture can still be missing.
    for (const [key, url] of inFlight) {
      const page = open.get(key);
      if (page?.fx.some(e => ['record', 'duplicate', 'failure'].includes(e[0]) || (e[0] === 'refused' && !page.counted))) { if (store && page.fx.some(e => e[0] === 'record') && !page.fx.some(e => e[0] === 'not_stored' || e[1] === 'capture')) apply.not_stored('not_finished', url); continue; }
      for (const [type, group, name, n] of page?.fx ?? []) if (type === 'add' && ['pages', 'rendered', 'fallback_after_http_failure'].includes(name) && !(group === 'firecrawl' && name === 'rendered')) counters[group][name] -= n;
      unfinished.push({ url, error: 'not_finished' });
    }
    for (const key of inFlight.keys()) settled.add(key);
    failures.unshift(...unfinished); givenUp = unfinished.length;   // first, because the report shows 50 at most
    ended = true; endPages(); over.abort(); httpClient.release();
    if (guardProxy) { bStats.blocked_connections = guardProxy.blocked.length; crawler.browserPool.destroy().catch(() => {}); }
  };
  let working = null;
  try {
    if (leftMs > 0 && pagesLeft > 0 && todo.length) {
      timer = setTimeout(() => { stoppedReason = 'time_budget'; crawler.stop('time budget reached'); }, leftMs);
      runStarted = Date.now();
      working = crawler.run();
      const cutOff = Number.isFinite(answerBy) && new Promise(r => { endTimer = setTimeout(() => { giveUp(); r(); }, Math.max(0, answerBy - END_MS - Date.now())); });
      await (cutOff ? Promise.race([working, cutOff]) : working);
    }
    // A page the limit left out: still in the queue, waiting for a place, or never queued. Error pages take a place too, so
    // stats.pages_fetched can be below max_pages here.
    if (!stoppedReason && ((oldJournal && (run.pages >= req.max_pages || skippedCounts.limit)) || lateShortcut || held.size || await fetchNext() || [...cut].some(k => !reached.has(k)))) stoppedReason = 'max_pages';
  } finally {
    clearTimeout(timer); clearTimeout(endTimer);
    // A clean-up that hangs must not hold the answer either.
    const cleaning = (ended ? working.catch(() => {}) : Promise.resolve()).then(cleanUp); cleaning.catch(() => {}); after(cleaning);
    if (!ended) await (Number.isFinite(answerBy) ? Promise.race([cleaning, new Promise(r => { endTimer = setTimeout(r, Math.max(0, answerBy - END_MS / 2 - Date.now())); })]) : cleaning);
    clearTimeout(endTimer);
  }

  return result();

  // Hoisted: also used above for a crawl that was stopped from outside.
  function result() {
  // Every page the crawl knows of is accounted for: read, failed, refused, or listed as not tried.
  for (const key of reached) if (!settled.has(key)) { const t = troubles.get(key); failures.push({ url: t?.url ?? spelled.get(key) ?? key, error: t?.error ?? 'not_finished' }); }
  const notTried = [];
  for (const key of new Set([...seeds.map(keyOf), ...depths.keys(), ...cut])) if (!reached.has(key) && !settled.has(key)) notTried.push({ url: spelled.get(key) ?? key, reason: cut.has(key) || stoppedReason === 'max_pages' ? 'page_limit' : stoppedReason ?? 'not_reached' });
  const missed = notTried.filter(p => p.reason !== 'page_limit').length;
  notTried.sort((a, b) => (a.reason === 'page_limit') - (b.reason === 'page_limit'));   // the list below is cut at 50
  const capNote = [];
  if (cap.problem) capNote.push(`Page capture was requested but could not be written (${cap.problem}); records were returned without capture fields${cap.stored ? ' for the pages after the failure' : ''}.`);
  const names = { too_large: `exceeded CRAWL_CAPTURE_MAX_BYTES (${policy.capture.maxBytes} bytes)`, total_cap: `would exceed CRAWL_CAPTURE_MAX_TOTAL_BYTES (${policy.capture.maxTotalBytes} bytes)`, not_finished: 'were still being written when the answer was due' };
  for (const [reason, urls] of Object.entries(cap.notStored)) if (names[reason]) capNote.push(`${urls.length} page(s) ${names[reason]} and were not stored: ${urls.slice(0, 5).join(', ')}${urls.length > 5 ? ', …' : ''}.`);
  const missing = records.filter(r => r.missing_required?.length).length;
  // mode=map: a failed /v2/map is a discovery failure, not a page that failed to render.
  const mapFails = fcStats.failures.filter(f => f.outcome.startsWith('map_'));
  const renderFails = fcStats.failures.filter(f => !f.outcome.startsWith('map_'));
  return {
    status: records.length ? (failures.length || cap.problem || fcStats.failures.length || fcStats.budget_skips || missed ? 'partial' : 'ok') : (failures.length || refused.length || fcStats.failures.length || fcStats.budget_skips || missed ? 'failed' : 'no_records'),
    crawl_id: id, profile: req.profile, mode: req.mode,
    firecrawl: { enabled: fc.enabled, render: req.render, pages_rendered: fcStats.rendered, http_failures_recovered: fcStats.fallback_after_http_failure, map_urls_found: fcStats.map_urls, render_budget_skips: fcStats.budget_skips, failures: fcStats.failures.slice(0, 20) },
    stats: { pages_fetched: run.pages, skipped: refused.length, links_not_followed: skippedCounts, records: records.length, duplicates: run.duplicates, failures: failures.length, not_tried: notTried.length, records_missing_required: missing, seconds: Math.round((Date.now() - started) / 100) / 10, stopped: stoppedReason },
    ...(req.render === 'browser' ? { browser: { device: req.device, user_agent: userAgent, pages_rendered: bStats.rendered, blocked_requests: bStats.blocked_requests, blocked_connections: bStats.blocked_connections ?? 0, blocked_websockets: bStats.blocked_websockets, pages_refused: bStats.refused_pages } } : {}),
    ...(store ? { capture: { enabled: true, stored: cap.stored, not_stored: Object.values(cap.notStored).reduce((n, u) => n + u.length, 0) } } : {}),
    records, failures: failures.slice(0, 50), refused: refused.slice(0, 50), not_tried: notTried.slice(0, 50),
    limitations: [
      req.render === 'browser'
        ? `Rendered in Chromium as a ${req.device} device (screen size, user agent and touch emulated; not a physical device). Every request the page made was address-checked; ${bStats.blocked_requests} blocked, WebSockets closed (${bStats.blocked_websockets}), and pages with a non-public hop were refused.`
        : fc.enabled
        ? `Pages built by JavaScript or blocked for plain HTTP are fetched through Firecrawl (render=${req.render}, at most ${policy.firecrawl.maxRendersPerCrawl} per crawl); each record's fetched_via says how it was fetched.`
        : 'Static HTML only (Firecrawl not configured): data rendered by JavaScript is not seen.',
      'Fixed extraction (JSON-LD, microdata, then selectors). Records listing missing_required fields are candidates for LLM fallback.',
      ...(mapFails.length ? [`Firecrawl /v2/map failed for ${mapFails.length} start URL(s) (${[...new Set(mapFails.map(f => f.outcome))].join(', ')}); those sites' URLs were not discovered${mapFellBackToStarts ? ', so only the start URL(s) were crawled, without following links' : ''}.`] : []),
      ...(renderFails.length ? [`Firecrawl failed for ${renderFails.length} page(s) (${[...new Set(renderFails.map(f => f.outcome))].join(', ')}); those pages were not rendered, so JavaScript-built data on them is missing.`] : []),
      ...(unreadSitemaps ? [`${unreadSitemaps} sitemap(s) or more were not read, or not to their end (at most ${MAX_SITEMAPS} per start URL and 5 MB each, same site only, not packed, and only if the site answers without an error or redirect); pages listed only there were not discovered.`] : []),
      ...(unlisted ? ['The crawl ended while the list of pages was still being made, so only the start pages are named; other pages of the site are missing here.'] : []),
      ...(givenUp ? [`The answer was due, so ${givenUp} page(s) still being read were given up; they are listed under failures as not_finished.`] : []),
      ...(fcStats.budget_skips ? [`${fcStats.budget_skips} page(s) were not rendered because the limit of${policy.firecrawl ? ` ${policy.firecrawl.maxRendersPerCrawl}` : ''} renders per crawl was reached; JavaScript-built data on them is missing.`] : []),
      ...(missed ? [`${missed} page(s) were not tried before the crawl ended (${stoppedReason ?? 'not_reached'}); they are listed under not_tried.`] : []),
      ...(STOPS[stoppedReason] ? [STOPS[stoppedReason]] : []),
      ...(Math.max(failures.length, refused.length, notTried.length) > 50 ? ['failures, refused and not_tried show 50 entries each at most; stats has the totals.'] : []),
      ...capNote,
      policy.respectRobots ? 'robots.txt is respected; disallowed pages are listed under refused (skipped_robotsTxt).' : 'robots.txt checking is OFF.',
    ],
  };
  }
}
