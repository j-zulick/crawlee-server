// Every crawl runs in a process of its own, so that no page can freeze, crash or fill the server: the server only waits, and
// stops the process when it hangs, takes too much memory or the answer is due. Finished pages are not lost with it. The crawl
// sends each one as a journal line (docs/JOBS.md), and the report is made from those lines with the same code. When time is
// left, a new process reads the pages that remain, without the one that broke the last process.
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runCrawl, BadRequest } from './crawl.mjs';
import { UrlRefused } from './ssrf.mjs';

const CHILD = fileURLToPath(new URL('./crawl-child.mjs', import.meta.url));
const MB = 1048576;
const MAX_STOPS = 8;             // after this many the crawl ends with what it has
const REPORT_MS = 2_000;         // kept free before an answer is due, to stop the process and make the report
const CLEAN_UP_MS = 5_000;       // for closing the browser after the answer
const MAX_REPORT_BYTES = 40 * MB;   // of finished pages in one crawl: the server holds them, and must not be filled either
const NO_ANSWER_DUE_MS = 300_000;   // a job may take this much longer than its time budget
const PAGE_ERRORS = { stalled: 'page_stalled', memory: 'page_out_of_memory', crashed: 'page_crashed' };

const read = path => { try { return readFileSync(path, 'utf8'); } catch { return ''; } };
const cgroup = file => parseInt(read('/sys/fs/cgroup/' + file), 10);   // NaN without cgroup v2 or without a limit
const containerUse = () => cgroup('memory.current') - Number(/^inactive_file (\d+)$/m.exec(read('/sys/fs/cgroup/memory.stat'))?.[1] ?? 0);
// The process and all it started: Chromium runs in process groups of its own. Linux only; elsewhere the process alone.
function family(pid) {
  const children = new Map(); let names = []; try { names = readdirSync('/proc'); } catch {}
  for (const n of names) if (/^\d+$/.test(n)) { const ppid = Number(/\) \S (\d+)/.exec(read(`/proc/${n}/stat`))?.[1]); if (ppid) children.set(ppid, [...(children.get(ppid) ?? []), Number(n)]); }
  const all = [pid]; for (const p of all) all.push(...(children.get(p) ?? []));
  return all;
}
const rss = pid => Number(/^VmRSS:\s+(\d+)/m.exec(read(`/proc/${pid}/status`))?.[1] ?? 0) * 1024;

export function isolationPolicy(env = {}) {
  const num = (v, d) => (Number(v) > 0 ? Number(v) : d);
  const limit = cgroup('memory.max');
  return Object.freeze({
    stallMs: num(env.CRAWL_STALL_SECONDS, 15) * 1000,
    memoryBytes: num(env.CRAWL_MEMORY_MB, (limit > 0 ? limit * 0.8 : 1600 * MB) / MB) * MB,
    containerBytes: limit > 0 ? limit * 0.85 : Infinity,
  });
}

// A crawl reads what strangers wrote, so its process gets no secret by name: its settings come with the request.
const childEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/TOKEN|KEY|SECRET|PASSWORD/i.test(k)));

const revive = e => {
  if (e.name === 'BadRequest') return new BadRequest(e.message);
  if (e.name === 'UrlRefused') return Object.assign(new UrlRefused(e.reason), e.refused && { refused: e.refused });
  return Object.assign(new Error(e.message), { name: e.name });
};

// -> crawl(body, policy, options), to be used like runCrawl(). Extra option `signal`: when it is aborted with the reason
// 'server_stopping' the crawl answers at once with the pages it has; with any other reason its answer is not wanted (null).
export function isolated(limits) {
  // One process. -> { out } | { error } | { why, open }: why it ended early, and the pages it was reading (key -> URL).
  async function attempt(request, { journal, until, signal, onLine, gone, room }) {
    const home = await mkdtemp(join(tmpdir(), 'crawl-'));
    const child = fork(CHILD, { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'advanced', execArgv: [`--max-old-space-size=${Math.floor(limits.memoryBytes * 0.7 / MB)}`], env: { ...childEnv(), TMPDIR: home } });
    const exited = new Promise(r => { child.once('exit', (code, sig) => r({ code, sig })); child.once('error', () => r({ code: null, sig: null })); });
    // What Crawlee prints can hold text from a page, line breaks included. Here one line stays one line.
    let printed = 0;
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', text => { for (const line of text.split('\n')) if (line.trim() && ++printed <= 200) console.error('crawl_log', JSON.stringify(line.slice(0, 300))); });
    let kids = [];
    const stop = () => { for (const pid of new Set([...family(child.pid ?? 0), ...kids])) if (pid) try { process.kill(pid, 'SIGKILL'); } catch {} };
    const open = new Map(); let timers = []; let onAbort;
    try {
      return await new Promise(resolve => {
        let heard = Date.now(); let done = false;
        const end = result => { if (!done) { done = true; resolve(result); } };
        const cut = why => { if (done) return; stop(); end({ why, open }); };
        onAbort = () => cut(signal.reason === 'server_stopping' ? 'server_stopping' : 'unwanted');
        if (signal?.aborted) return onAbort();
        signal?.addEventListener('abort', onAbort, { once: true });
        child.on('message', m => {
          heard = Date.now(); if (done) return;
          if (m.open) open.set(...m.open);
          else if (m.shut) open.delete(m.shut);
          else if (m.line) {
            room.left -= Buffer.byteLength(m.line); if (room.left < 0) return cut('report_full');   // the page stays open: it is reported as unfinished
            const line = JSON.parse(m.line); if (line.key) open.delete(line.key);
            Promise.resolve(onLine(line)).catch(() => {}).then(() => child.connected && child.send({ saved: m.n }, () => {}));
          } else if (m.replace) Promise.resolve(onLine(null, JSON.parse(m.replace))).then(() => child.connected && child.send({ saved: m.n }, () => {}), e => cut(e));
          else if (m.out) end({ out: JSON.parse(m.out) });
          else if (m.error) end({ error: m.error });
        });
        exited.then(({ code, sig }) => { if (!done) { stop(); end({ why: sig === 'SIGABRT' || code === 134 || sig === 'SIGKILL' ? 'memory' : 'crashed', open }); } });
        timers = [
          setInterval(() => {
            if (Date.now() - heard > limits.stallMs) return cut('stalled');
            kids = family(child.pid); if (rss(child.pid) > limits.memoryBytes || containerUse() > limits.containerBytes) cut('memory');   // the container also holds Chromium
          }, 150),
          ...(Number.isFinite(until) ? [setTimeout(cut, Math.max(0, until - Date.now()), 'time_budget')] : []),
        ];
        child.send({ ...request, journal }, e => { if (e) cut('crashed'); });
      });
    } finally {
      for (const t of timers) clearInterval(t);
      signal?.removeEventListener('abort', onAbort);
      // The browser is closed in peace after an answer, but not for ever.
      const late = setTimeout(stop, CLEAN_UP_MS);
      gone(exited.then(() => { clearTimeout(late); kids.length && stop(); return rm(home, { recursive: true, force: true, maxRetries: 3 }); }).catch(() => {}));
    }
  }

  return async function crawl(body, policy, { clientId = null, journal = null, answerBy = Infinity, after = () => {}, signal = null } = {}) {
    const started = Date.now(); const crawlId = journal?.crawlId ?? randomUUID(); let lines = [...(journal?.lines ?? [])];
    const until = Number.isFinite(answerBy) ? answerBy - REPORT_MS : started + policy.maxSeconds * 1000 + NO_ANSWER_DUE_MS;
    const onLine = async (line, all) => { if (all) { lines = all; await journal?.replace(all); } else { lines.push(line); if (line.key) pagesHere++; await journal?.append(line); } };
    const room = { left: MAX_REPORT_BYTES - lines.reduce((n, l) => n + Buffer.byteLength(JSON.stringify(l)), 0) };
    const cleaned = []; let concurrency; let pagesHere = 0;   // pages the present process has finished
    const report = (stopped, open = new Map()) => runCrawl(body, policy, { clientId, journal: { crawlId, lines, replace: async () => {}, append: async () => {} }, report: { stopped, open } });
    try {
      for (let stops = 0, again = 0, empty = 0; ;) {
        pagesHere = 0;
        const r = await attempt({ body: concurrency ? { ...body, concurrency } : body, policy, clientId, answerBy: Number.isFinite(answerBy) ? answerBy : null }, { journal: { crawlId, lines }, until, signal, onLine, room, gone: p => cleaned.push(p) });
        if (r.out) return r.out;
        if (r.error) throw revive(r.error);
        if (r.why instanceof Error) throw r.why;
        if (r.why === 'unwanted') return null;
        if (!PAGE_ERRORS[r.why]) return await report(r.why, r.open);
        console.error('crawl_stopped', r.why, r.open.size);
        // One page was being read: it is the cause, and is reported. Memory can also have been filled by the pages before it, so
        // when the process had read others, that page gets a process of its own first. With several the next processes read one at a time.
        const suspects = r.open.size;
        const sure = r.why === 'stalled' || !pagesHere;
        if (suspects === 1 && !sure) again++; else stops++;
        if (suspects === 1 && sure) {
          const [[key, url]] = r.open; const last = lines.at(-1);
          await onLine({ key, links: [], fx: [['failure', { url, error: PAGE_ERRORS[r.why] }]], t: Date.now() - started, r: last?.r ?? 0 });
          r.open.clear();
        }
        if (suspects > 1 || !sure) concurrency = 1;
        await Promise.all(cleaned);   // the next process needs the memory of this one
        // With no page begun, no page is to blame: one more try, unless it hung, because it would hang again.
        if ((!suspects && (r.why === 'stalled' || ++empty > 1)) || Math.max(stops, again) >= MAX_STOPS || until - Date.now() < 15_000) return await report(r.why, r.open);
      }
    } finally { after(Promise.all(cleaned)); }
  };
}
