// HTTP front for runCrawl. Bind to 127.0.0.1 / a private Docker network only; the
// research gateway is the only intended caller. Token: CRAWL_TOKEN_FILE (owner-only file).
import http from 'node:http';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { crawlPolicy, validateRequest, checkStarts, BadRequest } from './crawl.mjs';
import { isolated, isolationPolicy } from './isolate.mjs';
import { UrlRefused } from './ssrf.mjs';
import { storeFor, isCaptureId, sha256Hex, captureMacKey } from './capture.mjs';
import { makeResolveClient, ownsCapture } from './client.mjs';
import { DEVICE_NAMES } from './browser.mjs';
import { JobRunner, JobInterrupted, jobsPolicy, isJobId } from './jobs.mjs';

const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

// Memory in MB for /healthz, numbers only. The container figures cover Chromium too and leave out file cache the kernel can
// drop, as `docker stats` does. They are null where there is no cgroup v2, or no limit.
export async function memory(dir = '/sys/fs/cgroup') {
  const mb = n => Number.isFinite(n) && n >= 0 ? Math.round(n / 1048576) : null;
  const read = f => readFile(dir + '/' + f, 'utf8').catch(() => '');
  const [current, max, stat] = await Promise.all(['memory.current', 'memory.max', 'memory.stat'].map(read));
  const { rss, heapUsed } = process.memoryUsage(); const cache = Number(/^inactive_file (\d+)$/m.exec(stat)?.[1] ?? 0);
  return { process_mb: mb(rss), heap_mb: mb(heapUsed), container_mb: mb(Math.max(0, parseInt(current, 10) - cache)), limit_mb: mb(parseInt(max, 10)) };
}

export function createServer({ env = process.env, crawl = isolated(isolationPolicy(env)) } = {}) {
  const base = crawlPolicy(env);
  const token = env.CRAWL_TOKEN_FILE ? readFileSync(env.CRAWL_TOKEN_FILE, 'utf8').trim() : env.CRAWL_TOKEN || '';
  if (token.length < 24) throw Error('CRAWL_TOKEN_FILE must hold a token of 24+ characters');
  // Captures are written and read with a metadata MAC keyed from the token.
  const policy = { ...base, capture: Object.freeze({ ...base.capture, macKey: captureMacKey(token) }) };
  const resolveClient = makeResolveClient(token);
  const maxQueued = Number(env.CRAWL_MAX_QUEUED || 2);
  let running = 0; const waiters = [];
  let jobWaiting = 0;   // a waiting job is in line like a request but does not use up a CRAWL_MAX_QUEUED place
  // An answer is due this long after the request arrived, waiting in line included, so that callers and proxies with a time
  // limit get the pages read so far. A request that waited until too little time is left for a crawl is told `busy`.
  const answerSecs = Number(env.CRAWL_ANSWER_SECONDS || Math.min(Math.max(base.maxSeconds, 1) + 15, 86_400));
  if (!(answerSecs > 15 && answerSecs <= 86_400)) throw Error('CRAWL_ANSWER_SECONDS must be a number above 15, at most 86400');
  // A caller can ask for an earlier answer, for example because it stops waiting sooner: `answer_seconds` in the request.
  const answerTime = body => {
    const n = body?.answer_seconds; if (n === undefined) return answerSecs;
    if (!Number.isInteger(n) || n < 20 || n > 86_400) throw new BadRequest('answer_seconds_must_be_20_to_86400');
    return Math.min(n, answerSecs);
  };
  const stopping = new AbortController();   // aborted when the server is told to stop
  const acquire = (arrived, waitMs, signal) => {
    if (running < 1) { running++; return Promise.resolve(); }
    const busy = Object.assign(Error('busy'), { busy: true });
    if (waiters.length - jobWaiting >= maxQueued) return Promise.reject(busy);
    return new Promise((resolve, reject) => {
      const leave = () => { const i = waiters.indexOf(start); if (i < 0) return; waiters.splice(i, 1); clearTimeout(timer); reject(busy); };
      const timer = setTimeout(leave, Math.max(0, arrived + waitMs - Date.now()));
      const start = () => { clearTimeout(timer); signal.removeEventListener('abort', leave); resolve(); };
      signal.addEventListener('abort', leave, { once: true });
      waiters.push(start);
    });
  };
  const release = () => { const n = waiters.shift(); if (n) n(); else running--; };
  const acquireForJob = async () => { if (running < 1) { running++; return; } jobWaiting++; await new Promise(r => waiters.push(r)); jobWaiting--; };
  let served = 0;
  // When Firecrawl last rendered a page and last failed to, since the server started: `firecrawl: true` only says that it is set up.
  const renders = { last_success: null, last_failure: null, last_failure_outcome: null };
  const done = out => {
    served++; const at = new Date().toISOString(); const failed = out?.firecrawl?.failures?.at(-1);
    if (out?.firecrawl?.pages_rendered > 0) renders.last_success = at;
    if (failed) Object.assign(renders, { last_failure: at, last_failure_outcome: failed.outcome });
    return out;
  };
  const jobsCfg = jobsPolicy(env);
  const jobs = jobsCfg && new JobRunner(jobsCfg, { acquire: acquireForJob, release, run: async (body, opts) => {
    // A job that the server's stop cuts off has no result: its journal stays, and the next start goes on with it.
    // That holds for an error too: the next start gets the same error again if the stop did not cause it.
    const out = await crawl(body, policy, { ...opts, signal: stopping.signal }).catch(e => {
      if (!stopping.signal.aborted) throw e;
      console.error('job_error_while_stopping', e?.name, JSON.stringify(String(e?.message || '').slice(0, 200)));
    });
    if (stopping.signal.aborted) throw new JobInterrupted(); return done(out);
  } });

  const send = (res, code, obj) => { const b = JSON.stringify(obj); res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b), 'cache-control': 'no-store' }); res.end(b); };

  // Capture reads bypass the crawl queue. Fixed-window limit per client (CRAWL_CAPTURE_READS_PER_MIN, default 60).
  const readLimit = Number.isInteger(Number(env.CRAWL_CAPTURE_READS_PER_MIN)) && Number(env.CRAWL_CAPTURE_READS_PER_MIN) > 0 ? Number(env.CRAWL_CAPTURE_READS_PER_MIN) : 60;
  const reads = new Map();
  const allowRead = (id, now = Date.now()) => {
    const w = Math.floor(now / 60_000); const r = reads.get(id);
    if (!r || r.w !== w) { reads.clear(); reads.set(id, { w, n: 1 }); return true; }
    return ++r.n <= readLimit;
  };
  const META_FIELDS = ['capture_id', 'url', 'requested_url', 'fetched_at', 'http_status', 'content_type', 'size_bytes', 'sha256', 'fetch_method', 'rendered', 'recovered', 'device', 'user_agent', 'crawl_id'];
  const safeHeader = v => (/^[\x20-\x7e]*$/.test(String(v)) ? String(v) : encodeURI(String(v)).replace(/[^\x20-\x7e]/g, ''));
  const safeType = v => (typeof v === 'string' && /^[\w.+-]+\/[\w.+-]+(; ?[\w.-]+=[\w.\-"]+)*$/.test(v) ? v : 'application/octet-stream');
  const NOT_FOUND = { error: 'capture_not_found' };

  async function serveCapture(req, res, clientId) {
    if (!allowRead(clientId)) return send(res, 429, { error: 'rate_limited', retry_after_s: 60 });
    const rest = req.url.slice('/v1/captures/'.length);
    const metaOnly = rest.endsWith('/meta');
    const id = metaOnly ? rest.slice(0, -5) : rest;
    if (!isCaptureId(id)) return send(res, 400, { error: 'invalid_capture_id' });
    const store = storeFor(policy.capture);
    const meta = await store.readMeta(id);
    // Unknown, expired and foreign captures take the same path and give the same answer.
    if (!ownsCapture(clientId, meta) || meta.capture_id !== id) return send(res, 404, NOT_FOUND);
    if (!store.metaIntact(meta)) { console.error('capture_corrupt', id); return send(res, 500, { error: 'capture_corrupt' }); }
    if (metaOnly) return send(res, 200, Object.fromEntries(META_FIELDS.filter(k => k in meta).map(k => [k, meta[k]])));
    const body = await store.readBody(id);
    if (!body) return send(res, 404, NOT_FOUND);
    if (sha256Hex(body) !== meta.sha256) { console.error('capture_corrupt', id); return send(res, 500, { error: 'capture_corrupt' }); }
    res.writeHead(200, {
      'content-type': safeType(meta.content_type), 'content-length': body.length, 'cache-control': 'no-store',
      'x-capture-sha256': meta.sha256, 'x-capture-fetched-at': safeHeader(meta.fetched_at), 'x-capture-url': safeHeader(meta.url), 'x-capture-crawl-id': safeHeader(meta.crawl_id),
      'content-security-policy': 'sandbox', 'x-content-type-options': 'nosniff', 'content-disposition': `attachment; filename="capture-${id}.bin"`,
    });
    res.end(body);
  }

  const server = http.createServer(async (req, res) => {
    const arrived = Date.now();
    try {
      if (req.method === 'GET' && req.url === '/healthz') return send(res, 200, { ok: true, version: VERSION, memory: await memory(), firecrawl: !!policy.firecrawl, ...(policy.firecrawl && { firecrawl_renders: renders }), browser: policy.browser ? { devices: DEVICE_NAMES } : false, robots: policy.respectRobots ? 'respected' : 'ignored', running, queued: waiters.length, served, ...(jobs && { jobs: jobs.counts() }) });
      const clientId = resolveClient(req);
      if (!clientId) return send(res, 401, { error: 'unauthorized' });
      if (req.method === 'GET' && req.url.startsWith('/v1/captures/')) return await serveCapture(req, res, clientId);
      if (jobs && req.method === 'GET' && req.url.startsWith('/v1/jobs/')) {
        const id = req.url.slice('/v1/jobs/'.length);
        if (!isJobId(id)) return send(res, 400, { error: 'invalid_job_id' });
        const job = await jobs.view(id, clientId);
        return job ? send(res, 200, job) : send(res, 404, { error: 'job_not_found' });
      }
      const asJob = !!jobs && req.url === '/v1/jobs';
      if (req.method !== 'POST' || (req.url !== '/v1/crawl' && !asJob)) return send(res, 404, { error: 'not_found' });
      if (!/^application\/json/.test(req.headers['content-type'] || '')) return send(res, 415, { error: 'json_required' });
      let size = 0; const chunks = [];
      for await (const c of req) { size += c.length; if (size > 64_000) return send(res, 413, { error: 'body_too_large' }); chunks.push(c); }
      let body; try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return send(res, 400, { error: 'invalid_json' }); }
      if (asJob) {
        await checkStarts(validateRequest(body, policy).start_urls, policy);
        const added = await jobs.add(body, clientId);
        if (added.problem) return send(res, added.problem === 'jobs_unavailable' ? 503 : 429, { error: added.problem });
        return send(res, 202, { job_id: added.job_id, status: 'queued' });
      }
      const secs = answerTime(body);
      if (stopping.signal.aborted) return send(res, 503, { error: 'server_stopping', retry_after_s: 30 });
      // When the caller has gone, its place in line and its crawl are given up: the next caller should not wait for them.
      const left = new AbortController(); res.on('close', () => { if (!res.writableFinished) left.abort('caller_left'); });
      const signal = AbortSignal.any([left.signal, stopping.signal]);
      try { await acquire(arrived, (secs - 15) * 1000 * 2 / 3, signal); } catch { return stopping.signal.aborted ? send(res, 503, { error: 'server_stopping', retry_after_s: 30 }) : send(res, 429, { error: 'busy', retry_after_s: 30 }); }
      // The next crawl starts when this one is cleaned up, which can be after its answer.
      let cleanedUp; let timer; const answerBy = arrived + secs * 1000;
      const work = crawl(body, policy, { clientId, answerBy, signal, after: p => { cleanedUp = p; } });
      work.catch(() => {}).then(() => cleanedUp).catch(() => {}).then(release);
      const out = await Promise.race([work, new Promise(r => { timer = setTimeout(r, answerBy - Date.now(), null); })]).finally(() => clearTimeout(timer));
      if (left.signal.aborted) return res.destroy();
      if (!out) return send(res, 504, { error: 'crawl_timed_out' });   // stuck before or after the crawl itself
      return send(res, 200, done(out));
    } catch (e) {
      if (e instanceof BadRequest) return send(res, 400, { error: e.message });
      if (e instanceof UrlRefused) return send(res, 400, { error: 'url_refused', reason: e.reason, ...(e.refused && { refused: e.refused }) });
      if (e?.message === 'browser_unavailable') return send(res, 503, { error: 'browser_unavailable' });
      console.error('crawl_error', e?.name, JSON.stringify(String(e?.message || '').slice(0, 200)));
      return send(res, 500, { error: 'crawl_failed' });
    }
  });
  // Expired captures are removed now and then hourly, for as long as the server runs.
  server.on('close', storeFor(policy.capture).start());
  if (jobs) server.on('close', () => jobs.close());
  // Answers the crawls in progress with the pages read so far. Resolves when the answers are out, or after `ms`.
  server.stop = async (ms = 5_000) => {
    jobs?.close(); stopping.abort('server_stopping');
    const closed = new Promise(r => server.close(r)); server.closeIdleConnections();
    await Promise.race([closed, new Promise(r => setTimeout(r, ms))]);
  };
  return server;
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const host = process.env.CRAWL_BIND || '127.0.0.1'; const port = Number(process.env.CRAWL_PORT || 8794);
  const server = createServer(); server.listen(port, host, () => console.log(JSON.stringify({ msg: 'crawlee-server listening', host, port, version: VERSION })));
  for (const s of ['SIGTERM', 'SIGINT']) process.once(s, () => server.stop().then(() => process.exit(0)));
}
