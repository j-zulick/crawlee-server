# Security policy

Please report vulnerabilities privately through GitHub's **Report a vulnerability** button (Security tab), not in a
public issue. Expect a reply within a week.

In scope: SSRF bypasses (reaching private, loopback, link-local or metadata addresses), token bypass, crashes from a
crafted request or page, and secrets appearing in output or logs.

Design notes: the service is meant to sit on localhost or a private network behind its bearer token. Target URLs are
checked before every request, after every redirect and after Firecrawl rendering. The Firecrawl key is read from a
file and never returned.

## Browser mode (2.3.0)

In `render=browser` the page decides what Chromium fetches. Since 2.3.1 all of Chromium's connections, loopback
included, go through a guard proxy in the server process, which checks each host and port before connecting and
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

## Known npm advisories without an in-range fix (checked 23 Dec 2026)

`npm audit` reports 1 moderate and 15 high packages. They all trace back to two packages that `cheerio` brings in; the
other entries are the packages above them. Nothing in the allowed version ranges fixes either one, so nothing was changed.

| Package | Installed | Advisories | Fixed in | Why it is not in range |
|---|---|---|---|---|
| `css-what` | 6.2.2 | 3 moderate: [GHSA-4x64-245j-54h4](https://github.com/advisories/GHSA-4x64-245j-54h4), [GHSA-2xp8-p559-r942](https://github.com/advisories/GHSA-2xp8-p559-r942), [GHSA-9j36-46c5-8qff](https://github.com/advisories/GHSA-9j36-46c5-8qff) | 8.1.0 | `cheerio-select` 2.1.0 (latest) allows `^6.1.0`; 6.2.2 is the last 6.x |
| `domutils` | 3.2.2 | 2 high: [GHSA-42h4-gpjh-8xhf](https://github.com/advisories/GHSA-42h4-gpjh-8xhf), [GHSA-67qx-9g9r-35qr](https://github.com/advisories/GHSA-67qx-9g9r-35qr); 4 moderate: [GHSA-qx47-vpjg-465w](https://github.com/advisories/GHSA-qx47-vpjg-465w), [GHSA-f3vc-4w2g-4762](https://github.com/advisories/GHSA-f3vc-4w2g-4762), [GHSA-5pwf-qwq7-cwxj](https://github.com/advisories/GHSA-5pwf-qwq7-cwxj), [GHSA-pvqx-4ghw-x6gp](https://github.com/advisories/GHSA-pvqx-4ghw-x6gp) | after 4.0.2 (4.1.2 tested) | `cheerio` 1.2.0 (latest) allows `^3.2.2`; 3.2.2 is the last 3.x |

- **Forcing the versions with npm overrides:** `domutils` 4.1.2 breaks `cheerio` (37 of 93 tests fail with
  `adapter.isTag is not a function`). `css-what` 8.1.0 passes the 89 tests that run without Chromium, but it is two majors
  outside the range `cheerio-select` declares.
- **`css-what`:** it parses selectors, not pages. Selectors come only from callers holding the bearer token, and each is
  under 300 characters.
- **`domutils`:** it works on crawled pages, so a hostile page can reach it. The excessive-CPU advisories were not tested
  here. A related limit: in a local crawl, a page of 10,000 nested elements failed with `Maximum call stack size
  exceeded` and the rest of the crawl finished. That overflow comes from `domhandler`'s clone step, so updating
  `domutils` alone would not remove it.
- **Recheck** when `cheerio` or `cheerio-select` publishes a new release.
