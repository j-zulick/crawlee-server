// The process of one crawl, started by isolate.mjs. It talks to the server only over the channel it was started with.
import { Worker } from 'node:worker_threads';
import { runCrawl } from './crawl.mjs';

let n = 0; const waiting = new Map();
// Resolves when the server has the line, which for a job means that it is on disk.
const ask = message => new Promise(r => { waiting.set(++n, r); process.send({ ...message, n }); });
process.on('disconnect', () => process.exit());
// A process stuck in one long computation does not notice that its server is gone. This thread does: the parent is then another.
new Worker(`setInterval(() => { if (process.ppid !== ${process.ppid}) process.kill(process.pid, 'SIGKILL'); }, 2000)`, { eval: true, execArgv: [], resourceLimits: { maxOldGenerationSizeMb: 8 } }).unref();
setInterval(() => process.send({ beat: true }), 1000).unref();   // a process that hangs goes silent

process.on('message', async m => {
  if (m.saved) { waiting.get(m.saved)?.(); waiting.delete(m.saved); return; }
  let cleaning; let answer;
  try {
    const out = await runCrawl(m.body, m.policy, {
      clientId: m.clientId, answerBy: m.answerBy ?? Infinity, after: p => { cleaning = p; },
      journal: { ...m.journal, append: line => ask({ line: JSON.stringify(line) }), replace: lines => ask({ replace: JSON.stringify(lines) }) },
      onPage: (key, url) => process.send(url ? { open: [key, url] } : { shut: key }),
    });
    answer = { out: JSON.stringify(out) };
  } catch (e) { answer = { error: { name: e?.name, message: String(e?.message || '').slice(0, 1000), reason: e?.reason, refused: e?.refused } }; }
  await new Promise(r => process.send(answer, r));
  await Promise.resolve(cleaning).catch(() => {});
  process.exit();
});
