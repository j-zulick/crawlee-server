// Durable jobs: crawls that run in the background and continue after a restart. Off unless CRAWL_JOBS_DIR is set.
// Design, file layout and limits: docs/JOBS.md.
//
// Layout in CRAWL_JOBS_DIR, per job:  <job_id>.job.json  <job_id>.journal  <job_id>.result.json
// The .json files are written under a ".tmp-" name, flushed and renamed. The journal is append-only, one JSON line per
// start and per finished page, each flushed before the crawl moves on.
import { randomBytes, randomUUID } from 'node:crypto';
import { open, rename, rm, readdir, stat, access, constants } from 'node:fs/promises';
import { join } from 'node:path';
import { BadRequest } from './crawl.mjs';
import { UrlRefused } from './ssrf.mjs';
import { ownsCapture as owns } from './client.mjs';

const ID_RE = /^[0-9a-f]{48}$/;
export const isJobId = id => typeof id === 'string' && ID_RE.test(id);
const DAY_MS = 86_400_000;
const MAX_STARTS_WITHOUT_PROGRESS = 3;
const STORE_FAILED = 'job_store_write_failed';

export function jobsPolicy(env = {}) {
  const dir = (env.CRAWL_JOBS_DIR || '').trim();
  if (!dir) return null;
  const int = (v, d) => { const n = v === undefined || v === '' ? d : Number(v); return Number.isInteger(n) && n >= 1 ? n : d; };
  return Object.freeze({ dir, maxQueued: int(env.CRAWL_JOBS_MAX_QUEUED, 10), maxStored: int(env.CRAWL_JOBS_MAX_STORED, 100), ttlDays: int(env.CRAWL_JOBS_TTL_DAYS, 7) });
}

// starts: one { start, stuck } per start of the job; `stuck` is the number of starts just before it without a finished page
// (counted from the order of the lines for 2.5.3 and older). lines: the crawl's lines up to the first one cut off by a crash
// or damaged. Later lines rely on the ones before them, so their pages are fetched again too. stuck: starts since the last
// finished page, counted over every readable line, so damage does not make a job that got on look stuck.
const isLine = l => !!l && typeof l === 'object' && (typeof l.start === 'string' || (Array.isArray(l.fx) && l.fx.every(Array.isArray) && (Array.isArray(l.seeds) || typeof l.key === 'string')));
const parseJournal = text => {
  const starts = []; const lines = []; let stuck = 0; let damaged = false;
  for (const l of text.split('\n')) {
    let o = null; try { o = JSON.parse(l); } catch {}
    if (!isLine(o)) { damaged = true; continue; }
    if (o.start) { starts.push(o); stuck = (Number.isInteger(o.stuck) ? o.stuck : stuck) + 1; continue; }
    if (o.key) stuck = 0;
    if (!damaged) lines.push(o);
  }
  return { starts, lines, stuck };
};

// Reads a regular file of a bounded size. A link, pipe or device in the directory is refused instead of followed.
const MAX_FILE_BYTES = 100_000_000;
async function readOwn(path) {
  const fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_FILE_BYTES) throw Object.assign(Error('not a usable file'), { code: 'EFILE' });
    return await fh.readFile('utf8');
  } finally { await fh.close(); }
}

const recordsIn = line => (line.fx || []).filter(e => e[0] === 'record').length;
const progressOf = lines => { const pages = lines.filter(l => typeof l.key === 'string'); return { pages: new Set(pages.map(l => l.key)).size, records: pages.reduce((n, l) => n + recordsIn(l), 0) }; };

// What POST /v1/crawl would answer for the same error, as a job's `error` fields.
function jobError(e) {
  if (e instanceof BadRequest) return { error: e.message };
  if (e instanceof UrlRefused) return { error: 'url_refused', reason: e.reason, ...(e.refused && { refused: e.refused }) };
  if (e?.message === 'browser_unavailable') return { error: 'browser_unavailable' };
  console.error('job_error', e?.name, JSON.stringify(String(e?.message || '').slice(0, 200)));
  return { error: 'crawl_failed' };
}

// Thrown by run() when the server stops: the job has no outcome, and the next start goes on from its journal.
export class JobInterrupted extends Error {}

export class JobRunner {
  #jobs = new Map();   // job_id -> { meta, status, startedAt, finishedAt, starts, pages, records, error? }
  #busy = false; #closed = false; #adding = 0; #timer;

  // run(request, { clientId, journal }) does the crawl; acquire/release share the server's one crawl slot.
  constructor(cfg, { run, acquire, release }) {
    this.cfg = cfg; this.run = run; this.acquire = acquire; this.release = release;
    this.ready = this.#load().catch(e => console.error('jobs_unavailable', e?.code || e?.name)).then(() => { this.#next(); });
    this.#timer = setInterval(() => this.sweep().catch(() => {}), 3_600_000); this.#timer.unref();
  }

  close() { this.#closed = true; clearInterval(this.#timer); }

  #path(id, ext) { return join(this.cfg.dir, `${id}.${ext}`); }

  async #put(id, ext, obj) {
    const tmp = join(this.cfg.dir, `.tmp-${id}.${ext}`);
    try {
      const fh = await open(tmp, 'w', 0o600);
      try { await fh.writeFile(typeof obj === 'string' ? obj : JSON.stringify(obj) + '\n'); await fh.sync(); } finally { await fh.close(); }
      await rename(tmp, this.#path(id, ext));
      const dir = await open(this.cfg.dir, 'r'); try { await dir.sync(); } finally { await dir.close(); }
    } catch (e) { await rm(tmp, { force: true }).catch(() => {}); throw e; }
  }

  async #read(id, ext) { try { return JSON.parse(await readOwn(this.#path(id, ext))); } catch { return null; } }
  async #journal(id) { try { return parseJournal(await readOwn(this.#path(id, 'journal'))); } catch (e) { if (e.code === 'ENOENT') return parseJournal(''); throw e; } }

  async #load() {
    const names = await readdir(this.cfg.dir);
    for (const f of names.filter(n => n.startsWith('.tmp-'))) await rm(join(this.cfg.dir, f), { force: true }).catch(() => {});
    for (const f of names.filter(n => n.endsWith('.job.json') && ID_RE.test(n.slice(0, 48)) && n.length === 57)) {
      const id = f.slice(0, 48);
      const meta = await this.#read(id, 'job.json');
      // One damaged job must not hide the others.
      const saved = await this.#journal(id).catch(() => null);
      if (meta?.job_id !== id || !meta.request || typeof meta.created_at !== 'string' || !saved) { console.error('job_unreadable', id); continue; }
      const end = await this.#read(id, 'result.json');   // a damaged result counts as none: the job runs again
      if (end && Number.isFinite(Date.parse(end.finished_at)) && (end.result || end.error)) {
        await rm(this.#path(id, 'journal'), { force: true }).catch(() => {});   // left when the stop came right after the result was saved
        this.#jobs.set(id, { meta, status: end.error ? 'failed' : 'finished', startedAt: end.started_at, finishedAt: end.finished_at, starts: end.starts });
      } else this.#jobs.set(id, { meta, status: 'queued', startedAt: saved.starts[0]?.start ?? null, starts: saved.starts.length, ...progressOf(saved.lines) });
    }
    await this.sweep();
  }

  counts() { const n = { queued: 0, running: 0 }; for (const j of this.#jobs.values()) if (j.status in n) n[j.status]++; return n; }

  // -> { job_id } | { problem: 'jobs_full' | 'job_store_full' | 'jobs_unavailable' }. On disk before it returns.
  async add(request, clientId) {
    await this.ready;
    const { queued, running } = this.counts();
    if (queued + running + this.#adding >= this.cfg.maxQueued) return { problem: 'jobs_full' };
    if (this.#jobs.size + this.#adding >= this.cfg.maxStored) return { problem: 'job_store_full' };
    const meta = { job_id: randomBytes(24).toString('hex'), crawl_id: randomUUID(), client_id: clientId, created_at: new Date().toISOString(), request };
    this.#adding++;
    try {
      if (!(await stat(this.cfg.dir)).isDirectory()) throw Error('not a directory');
      await access(this.cfg.dir, constants.W_OK);
      await this.#put(meta.job_id, 'job.json', meta);
    } catch (e) { console.error('jobs_unavailable', e?.code || e?.name); return { problem: 'jobs_unavailable' }; } finally { this.#adding--; }
    this.#jobs.set(meta.job_id, { meta, status: 'queued', startedAt: null, starts: 0, pages: 0, records: 0 });
    this.#next();
    return { job_id: meta.job_id };
  }

  // The job as its owner sees it, or null for an unknown, expired or foreign id.
  async view(id, clientId) {
    await this.ready;
    const j = isJobId(id) ? this.#jobs.get(id) : null;
    if (!owns(clientId, j?.meta)) return null;
    const base = { job_id: id, status: j.status, created_at: j.meta.created_at, started_at: j.startedAt ?? null, finished_at: j.finishedAt ?? null, restarts: Math.max(0, (j.starts || 0) - (j.status === 'queued' ? 0 : 1)) };
    if (j.status === 'queued' || j.status === 'running') return { ...base, progress: { pages_done: j.pages, records: j.records } };
    if (j.unsaved) return { ...base, ...j.unsaved };
    const end = await this.#read(id, 'result.json');
    if (!end) return null;
    const { job_id: _, started_at: _s, finished_at: _f, starts: _n, ...outcome } = end;
    return { ...base, ...outcome };
  }

  async #next() {
    if (this.#busy || this.#closed) return;
    const [job] = [...this.#jobs.values()].filter(j => j.status === 'queued').sort((a, b) => (a.meta.created_at < b.meta.created_at ? -1 : 1));
    if (!job) return;
    this.#busy = true;
    await this.acquire();
    try { if (!this.#closed) await this.#runJob(job); } finally { this.release(); this.#busy = false; }
    this.#next();
  }

  async #runJob(job) {
    const { job_id: id, crawl_id: crawlId, client_id: clientId, request } = job.meta;
    let file = null; let outcome;
    try {
      const saved = await this.#journal(id); const { stuck } = saved;
      // The start is saved first, so a job that kills the server is counted.
      const starts = [...saved.starts, { start: new Date().toISOString(), stuck }];
      Object.assign(job, { status: 'running', startedAt: starts[0].start, starts: starts.length });
      if (stuck >= MAX_STARTS_WITHOUT_PROGRESS) { job.starts--; outcome = { error: 'restart_limit' }; }
      else {
        const body = ls => ls.map(l => JSON.stringify(l) + '\n').join('');
        const rewrite = async ls => { await file?.close(); file = null; await this.#put(id, 'journal', body(ls)); file = await open(this.#path(id, 'journal'), 'a', 0o600); };
        // The starts since the last finished page stay last, as 2.5.3 and older count them.
        const keep = ls => rewrite([...starts.slice(0, -(stuck + 1)), ...ls, ...starts.slice(-(stuck + 1))]);
        await keep(saved.lines);
        let tail = Promise.resolve(); let broken = false; let keys = new Set();   // a page can have two lines
        const journal = {
          crawlId, lines: saved.lines,
          // Keeps only the lines the crawl could replay.
          replace: ls => { Object.assign(job, progressOf(ls)); keys = new Set(ls.map(l => l.key)); return keep(ls); },
          // One write at a time. After a failed write nothing more is saved; the crawl goes on in memory.
          append: line => (tail = tail.then(async () => {
            if (line.key) { if (!keys.has(line.key)) job.pages++; keys.add(line.key); job.records += recordsIn(line); }
            if (broken) return;
            try { await file.appendFile(JSON.stringify(line) + '\n'); await file.datasync(); } catch (e) { broken = true; console.error('job_journal_write_failed', id, e?.code); }
          })),
        };
        let interrupted = false;
        try { outcome = { result: await this.run(request, { clientId, journal }) }; } catch (e) { interrupted = e instanceof JobInterrupted; if (!interrupted) outcome = jobError(e); }
        await tail;
        if (interrupted) { await file?.close(); return; }
      }
    } catch (e) { console.error('job_store_failed', id, e?.code || e?.name); outcome = { error: STORE_FAILED }; }
    await file?.close().catch(() => {});
    job.finishedAt = new Date().toISOString();
    // A job that failed because its files could not be written keeps them: the next start tries it again.
    if (outcome.error === STORE_FAILED) job.unsaved = outcome;
    else {
      try {
        await this.#put(id, 'result.json', { job_id: id, started_at: job.startedAt, finished_at: job.finishedAt, starts: job.starts, ...outcome });
        await rm(this.#path(id, 'journal'), { force: true }).catch(() => {});
      } catch (e) { console.error('job_result_write_failed', id, e?.code); outcome = { error: STORE_FAILED }; job.unsaved = outcome; }
    }
    job.status = outcome.error ? 'failed' : 'finished';
  }

  // Removes finished jobs older than the TTL. Unfinished jobs are never removed.
  async sweep(now = Date.now()) {
    for (const [id, j] of this.#jobs) {
      if (!j.finishedAt || now - Date.parse(j.finishedAt) <= this.cfg.ttlDays * DAY_MS) continue;
      // The job file goes last: until it is gone the rest can be cleaned up again.
      for (const ext of ['journal', 'result.json', 'job.json']) await rm(this.#path(id, ext), { force: true });
      this.#jobs.delete(id);
    }
  }
}
