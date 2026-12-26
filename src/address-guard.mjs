// Connections of plain HTTP mode. checkUrl() looks a name up before a request, and an HTTP client looks it up again to connect: a
// name server that changes its answer in between could lead the request to a private address. So the client connects through
// this local SOCKS5 server, which looks the name up once, checks the addresses, and connects to one of those. Nothing of the
// request changes on the way. In browser mode GuardProxy (browser.mjs) does the same for Chromium.
import net from 'node:net';
import { once } from 'node:events';
import { lookup } from 'node:dns/promises';
import { checkUrl, UrlRefused } from './ssrf.mjs';

const REPLY = code => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);
const NOT_ALLOWED = 2, UNREACHABLE = 4, REFUSED = 5;
// In words: Crawlee takes the code of a refused connection in a message for a fault of its own session, and adds text to it.
const WORDS = { ECONNREFUSED: 'connection refused', ECONNRESET: 'connection reset', ETIMEDOUT: 'connection timed out', EHOSTUNREACH: 'host unreachable', ENETUNREACH: 'network unreachable' };
const remember = (list, entry) => { list.push(entry); if (list.length > 200) list.shift(); };
const HANDSHAKE_MS = 10_000;
const LOOKUP_MS = 15_000;   // a name server that is down costs 5 to 10 s before the next one is asked; a page gives up after 20 s
const ADDRESS_MS = 2500;   // per address of a site that has several; the 250 ms of Node gives up on a far one

export class AddressGuard {
  #server = null; #starting = null; #sockets = new Set();
  refused = []; failed = [];   // { host, reason, at }; a host as in URL.hostname

  constructor(policy) { this.policy = policy; }

  // -> the proxy URL for the client. "socks5h": the client passes the name on and looks nothing up itself.
  start() {
    return this.#starting ??= (async () => {
      this.#server = net.createServer(s => { this.#keep(s); this.#serve(s).catch(() => s.destroy()); }).listen(0, '127.0.0.1');
      await once(this.#server, 'listening'); this.#server.unref();
      return `socks5h://127.0.0.1:${this.#server.address().port}`;
    })();
  }

  close() { this.#server?.close(); for (const s of this.#sockets) s.destroy(); }

  // The reason a connection to this host was refused for since `from`, or null.
  reasonFor(host, from) { return this.refused.findLast(r => r.at >= from && r.host === host)?.reason ?? null; }

  failureOf(host, from) { return this.failed.findLast(r => r.at >= from && r.host === host)?.reason ?? null; }

  #keep(socket) { this.#sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => this.#sockets.delete(socket)); }

  // RFC 1928, without a login and only CONNECT: what the client sends.
  async #serve(client) {
    client.setTimeout(HANDSHAKE_MS, () => client.destroy()); client.setNoDelay(true);
    const take = async n => { for (let bytes; ;) { if ((bytes = client.read(n))) return bytes; await once(client, 'readable', { signal: AbortSignal.timeout(HANDSHAKE_MS) }); } };
    const [version, methods] = await take(2); await take(methods); if (version !== 5) return client.destroy();
    client.write(Buffer.from([5, 0]));
    const [, command, , type] = await take(4);
    const host = type === 3 ? (await take((await take(1))[0])).toString('latin1').toLowerCase() : type === 1 ? [...await take(4)].join('.') : (await take(16)).toString('hex').match(/.{4}/g).join(':');
    const port = (await take(2)).readUInt16BE();
    if (command !== 1) return client.end(REPLY(7));

    const target = `http://${type === 4 ? `[${host}]` : host}:${port}/`; const name = URL.canParse(target) ? new URL(target).hostname : host;
    const missed = reason => remember(this.failed, { host: name, reason, at: Date.now() });
    client.setTimeout(0);   // from here on the lookup has its own limit, and the connection has that of the client
    let addresses = null; let late; const limit = new Promise((_, no) => { late = setTimeout(() => no(new UrlRefused('late')), this.policy.lookupMs ?? LOOKUP_MS); client.once('close', () => clearTimeout(late)); });
    try {
      await Promise.race([limit, checkUrl(target, this.policy, async (...args) => (addresses = await (this.policy.resolver ?? lookup)(...args)))]);
    } catch (e) {
      const reason = e instanceof UrlRefused ? e.reason : 'invalid_url';
      if (reason === 'dns_failed' || reason === 'late') { missed(reason === 'late' ? 'the name lookup took too long' : reason); return client.end(REPLY(UNREACHABLE)); }
      remember(this.refused, { host: name, reason, at: Date.now() }); return client.end(REPLY(NOT_ALLOWED));
    } finally { clearTimeout(late); }
    if (client.destroyed) return;   // given up meanwhile
    // The addresses just checked, and no others. A host of CRAWL_ALLOW_PRIVATE_HOSTS is not looked up by the check.
    const checked = addresses && { lookup: (_name, options, done) => (options.all ? done(null, addresses) : done(null, addresses[0].address, addresses[0].family)) };
    const site = (this.policy.connect ?? net.connect)({ host, port, autoSelectFamilyAttemptTimeout: ADDRESS_MS, ...checked }); this.#keep(site); site.setNoDelay(true);
    let through = false; site.once('error', e => through || missed(WORDS[e.code] ?? 'no connection'));
    site.once('connect', () => { through = true; client.write(REPLY(0)); client.pipe(site); site.pipe(client); });
    // A connection that broke must not look like one that ended: a page without a length would then pass for whole.
    site.once('close', broken => (!through ? client.end(REPLY(REFUSED)) : broken ? client.resetAndDestroy() : client.destroySoon())); client.once('close', () => site.destroy());
  }
}
