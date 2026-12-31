# Security policy

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button (Security tab), not in a
public issue. Expect a reply within a week.

In scope: SSRF bypasses (reaching private, loopback, link-local or metadata addresses), token bypass, crashes from a
crafted request or page, and secrets appearing in output or logs.

Design notes: the service is meant to sit on localhost or a private network behind its bearer token. Target URLs are
checked before every request, after every redirect and after Firecrawl rendering. The Firecrawl key is read from a
file and never returned.

Since 2.7.2 plain HTTP mode connects through a small guard server inside the crawl's process, which looks a name up once, checks the
addresses and connects to one of those, as browser mode has done since 2.3.1. A name server that changes its answer in between
cannot lead a request to a private address. With `CRAWL_PROXY_URL` set, that proxy looks the names up itself. An egress firewall on the
host remains the outer layer; run one where private services listen without a login.

Since 2.7.0 every crawl runs in a child process with limits on time and memory, so that a hostile page can end at most its own
crawl's process. The child gets the crawl settings over a private channel, not in its arguments, and not the server token.

## Browser mode (2.3.0)

In `render=browser` the page decides what Chromium fetches. Since 2.3.1 all of Chromium's connections, loopback
included, go through a guard proxy in the crawl's own process, which checks each host and port before connecting and
resolves DNS itself, so redirect hops, WebSocket tunnels and rebinding DNS answers cannot reach a private address. Every
request is also checked by `page.route()`, and every requested URL again after the load; any non-public hop refuses the
page and nothing from it is returned or stored. WebSockets are closed, service workers blocked and WebRTC limited to
proxied UDP. With `CRAWL_PROXY_URL` set, the upstream proxy resolves names after the guard's check; an egress firewall
on the host remains the outer layer. Chromium runs without its own sandbox (Playwright's default in containers),
as the unprivileged `node` user with no capabilities and a read-only root. Details: [docs/BROWSER.md](docs/BROWSER.md).

## Threat model: page captures (2.2.0)

Captures (`capture: true`) store the raw bytes a crawl received, with a SHA-256, fetch time and the owning `client_id`.

**What the hash proves:** the bytes returned by `GET /v1/captures/:id` are the bytes the server stored. They have not
changed since storage. The SHA-256 is rechecked on every read; a mismatch gives 500 `capture_corrupt` and no body.

**What it does not prove:**
- that the website really served those bytes. The server records what it received; a compromised site, proxy, CDN or
  DNS answer would be captured as received.
- that the fetch was honest. A capture is evidence of what this server stored, not a signed statement by the site.
  `fetched_at` is the server's clock.
- anything about content that was never captured (pages over `CRAWL_CAPTURE_MAX_BYTES`, or crawls with capture off).

**Metadata MAC.** A hash stored next to the body only protects against a change to one of the two. So each capture's
metadata carries a `mac`: HMAC-SHA-256 over the canonical metadata (including `sha256`, `client_id` and `url`), keyed
from the server token. Replacing a body and editing its `sha256`, changing `url` or `fetched_at`, or changing the owner
on disk is detected on read (500 `capture_corrupt`). Chosen over only documenting the limit because it is a few lines
and needs no new secret.

**Known limits:**
- Someone who can write the capture volume **and** knows the server token can forge a valid capture. Protect the
  volume (mode 0600, private volume) and the token.
- Someone who can write the volume can delete captures; a missing body reads as 404 `capture_not_found`, the same as an
  unknown id.
- Rotating the token makes every older capture unreadable (new `client_id`, new MAC key) until the TTL sweep removes it
  (see docs/CAPTURE.md).
- The MAC key comes from the shared token in 2.2.0. A per-client or separate key is open until there are per-client tokens.

**Ownership.** Only the client whose token made the crawl can read a capture. Unknown, expired and other-client ids
return the same 404. Ids are 192 random bits and there is no listing endpoint. Captured content is never logged or put
in `/healthz`.

These properties are tested in `test/captures.security.test.mjs`; weakening the hash check, the MAC check or the
ownership check makes tests fail.

## Durable jobs

Off unless `CRAWL_JOBS_DIR` is set. Job files hold the request, the results and the owning `client_id`, never the token. They are
mode 0600 and only the client whose token made the job can read it; every other id gets the same 404. Job files are **not**
signed: someone who can write to the directory can change a result or a queued request. Every address is still checked
before it is fetched, so a changed request cannot reach a private address. Keep the volume private.

## npm advisories (checked 30 Dec 2026)

`npm audit` finds nothing. Three rules in `package.json` make that so:

- **`domutils`** had 2 high and 4 moderate advisories up to 4.0.2. `cheerio` 1.2.0 (latest) wants 3.x, and 4.x alone breaks it
  (`adapter.isTag is not a function`). `vendor/domutils` is `domutils` 4.1.2 plus the six functions that `css-select` 5 misses.
  Once a `cheerio` release uses a fixed `domutils` itself, remove all of it together: that folder, both `domutils` lines in
  `package.json`, the three `COPY vendor` lines in the `Dockerfile`, `test/domutils.test.mjs` and the line in `NOTICES.md`.
- **`css-what`** had 3 moderate advisories up to 6.2.2. An override installs 8.1.0, which is outside the range that
  `cheerio-select` 2.1.0 declares (`^6.1.0`). Remove the override once `cheerio-select` allows a fixed version.
- **`minimatch`** had 1 moderate advisory up to 11.0.24. An override installs 11.0.31, inside the range Crawlee declares.

A related limit stays: in a local crawl, a page of about 1,600 nested elements already fails with `Maximum call stack size exceeded`; the
rest of the crawl finishes. That overflow comes from `domhandler`'s clone step, not from `domutils`.

**Recheck** when `cheerio` or `cheerio-select` publishes a new release.
