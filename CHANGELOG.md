# Changelog

## 2.7.5 — Dec 2026

- Security: `domutils` 4.1.2 (was 3.2.2, two high and four moderate advisories) and `minimatch` 11.0.31 (was 11.0.12, one moderate). `npm audit` finds
  nothing any more. `cheerio` 1.2.0 cannot use `domutils` 4 as it is, so the small package in `vendor/domutils` adds the six functions it misses.
- Very deep nesting no longer overflows in `domutils` itself. Such pages still fail as before, seen from about 1,600 nested elements on: another
  step overflows (`domhandler`, see SECURITY.md). Only that page is lost.
- DEPLOYMENT.md says when there is a new release: only when crawls really fail or a serious hole can be reached from outside.

## 2.7.4 — Dec 2026

- The images no longer hold npm. The server never ran it, and packages inside it (`tar`, `promzard`) have security advisories.
- Playwright 1.66.1 (was 1.66.0), with Chromium 161 in the browser image (was 160). Crawlee stays at 4.0.1: 4.0.2 keeps every finished crawler in memory.

## 2.7.3 — Dec 2026

- A page of plain HTTP mode that fails because its name is not looked up in time says so (`the name lookup took too long`). Its
  connection now waits 15 seconds for the lookup, not 10, within the page's own limit of 20 seconds. A crawl that ends during a
  lookup opens no connection any more.

## 2.7.2 — Dec 2026

- Plain HTTP requests (pages, robots.txt, sitemaps, redirects) connect to the very address that was checked. The name was looked
  up once for the check and again for the connection, so a name server that changed its answer in between could lead a request to
  a private address. With `CRAWL_PROXY_URL` set, that proxy still makes the connections of plain HTTP mode for pages and robots.txt. The variables
  `HTTP_PROXY` and `HTTPS_PROXY`, which plain HTTP requests used to follow without a word in the documents, are not used.
- A crawl process that ends before it has begun a page gets one more try.
- A crawl process stuck in a long computation ends when its server is killed.
- `browser.user_agent` is also given for a browser crawl that was stopped.
- A resumed job no longer fails when Firecrawl was removed from the settings after its render limit was reached.
- An error in a job while the server stops is logged (`job_error_while_stopping`).

## 2.7.1 — Dec 2026

- A crawl that is stopped while it still makes its list of pages (mode `sitemap` or `map`) is answered at once, and says that only
  the start pages are named. The server used to make that list again by itself, without a time limit: a restart cut the caller
  off, a stopped crawl could keep its place, and a slow search pattern could freeze the server.
- A browser crawl (`render: "browser"`) that is stopped from outside answers with the pages it has. It gave a 500 and lost them.
- A job that is cut off by the server's stop goes on after the restart, also when its crawl failed in that moment.
- `not_tried` and `failures` have each address as the caller, the sitemap or the link gave it, not a tidied form.
- The process of a crawl no longer gets environment variables whose name says that they hold a secret.

## 2.7.0 — Dec 2026

- Every crawl runs in a process of its own. A page can no longer freeze, crash or fill the server: a crawl process that is
  silent for `CRAWL_STALL_SECONDS` (15) or takes too much memory is stopped. The page that broke it is a failure
  (`page_stalled`, `page_out_of_memory` or `page_crashed`), and the other pages are still read.
- The response accounts for every page the crawl knew of. New: `not_tried` lists pages that were found and not tried, each with
  the reason, and `stats.not_tried` counts them. A page whose first try had failed when time ran out is a failure.
- `status` is `partial` instead of `ok` when pages were not tried for another reason than `max_pages`, or when Firecrawl
  failed or its render limit was reached. Without records such a crawl is `failed` instead of `no_records`.
- New request field `answer_seconds`: the caller's own time limit for the answer, when it is shorter than the server's.
- A caller that disconnects gives up its crawl or its place in line, so the next caller does not wait for it.
- On SIGTERM a running crawl is answered with the pages it has, waiting requests get 503 `server_stopping`, and jobs go on
  after the restart.
- Fix: an HTML page that leaves out the `<body>` tag has its text.
- Fix (`render: "browser"`): an image or script that redirects to a host name that doesn't exist no longer refuses the
  whole page. A private address or a port that is not allowed still does.
- Fix: a page that names a microdata property `constructor` is read.
- A link repeated on a page is handled once, with `<base href>` respected everywhere. Links over 8,000 characters are left
  out (`links_not_followed.too_long`). A page is read up to 25 MB, unpacked. A record of more than a million characters is cut
  and marked `truncated`, and a crawl ends when its pages reach 40 MB (`stats.stopped` is `report_full`).
- `/healthz` shows when Firecrawl last rendered a page and last failed to (`firecrawl_renders`).
- What Crawlee prints appears in the server log as one quoted `crawl_log` line per line.

## 2.6.0 — Dec 2026

- `POST /v1/crawl` answers within a fixed time after the request arrived, waiting in line included: `CRAWL_ANSWER_SECONDS`,
  by default `CRAWL_MAX_SECONDS` + 15, so 165 seconds. Before, slow pages could hold the answer about 95 seconds beyond
  the time budget, and time in line came on top, so a caller or proxy with a time limit lost the whole result.
  - No page is started in the last 15 seconds. Pages still being read 5 seconds before the end are given up and listed under
    `failures` as `not_finished`; everything read before is returned, with `stats.stopped` = `time_budget`.
    Firecrawl renders still running or waiting are ended.
    A page whose record is ready but whose capture is still being written is returned without its capture.
  - Finding the pages (`mode` `sitemap` or `map`) takes at most half of the time.
  - A request that waited in line until less than about a third of its crawl time is left gets 429 `busy`.
  - A crawl that is stuck gets 504 `crawl_timed_out`.
  - Jobs (`/v1/jobs`) are not limited this way: nobody waits for them.

## 2.5.9 — Dec 2026

- Fix: when Firecrawl returns a page that can't be read, for example one nested thousands of levels deep, only that page is
  listed in `failures`. Before, the whole crawl ended in an error and its other pages were lost.
- Fix: `firecrawl.http_failures_recovered` counts a page only when it was read, and once.
- The messages of `crawl_error`, `job_error` and `firecrawl_page_unreadable` in the server log are quoted, so a line break in one
  can't start a line of its own.
- Fix (`/v1/jobs`): `progress.pages_done` counts a page once. Since 2.5.8 a page that robots.txt refuses or that
  redirects to another host could count twice.

## 2.5.8 — Dec 2026

- Fix (`mode: "crawl"`): when a queued page is refused by robots.txt or redirects to another host, a link that the page limit
  had left out is tried in its place, also after a restart. Before, such a crawl could stop below `max_pages`. A page that
  redirects to another host still counts with `render: "browser"`. When the start URLs are on several hosts and Firecrawl is
  on, it also counts on pages fetched through Firecrawl, after a restart, and for a link tried in place of another.
- Fix (`mode: "sitemap"`): sitemaps with a namespace prefix (`<sm:loc>`) or CDATA are read, and every entry of a sitemap index
  is treated as a sitemap, also when its name does not end in `.xml`. Before, such pages were missing without a notice.
- Fix: the notice about sitemaps that were not read counts a sitemap once, also when start URLs spell its address differently.
- Security: `css-what` 8.1.0 is installed instead of 6.2.2, which had three moderate advisories. `domutils` keeps its open
  advisories until `cheerio` allows a fixed version (SECURITY.md).
  Changed with it: in `selectors` and `link_selector`, a name that starts with `@`, `{`, `}` or `(` must now be escaped, as
  CSS asks: `[\\@click]` in JSON, not `[@click]`. Unescaped it is an error: the field is empty or the page fails.

## 2.5.7 — Dec 2026

- `mode: "sitemap"`: `limitations` now says how many sitemaps were not read, or not to their end. At most 10 are read for a
  start URL (a sitemap index counts as one), and 5 MB of each. Sitemaps on another site, packed ones (`.gz`) and those that
  answer with an error or a redirect are not read either. Before, the pages listed there were missing without a notice.
- Fix: when one sitemap of an index can't be reached, the pages found in the sitemaps before it are still crawled.
- `/healthz` shows `memory`, four numbers in MB: the server process, its JavaScript heap, the whole container (Chromium
  included) and the container's limit. The last two are `null` where they can't be read.
- Correction to the 2.5.6 notes below: how long after its time budget a crawl can return.

## 2.5.6 — Dec 2026

- Fix: a site that never answers and keeps the connection open no longer holds its crawl in memory. The connection is closed
  after 35 seconds at the latest.
- Fix: no robots.txt is requested any more after a crawl has returned. A page that ran out of time could go on with the
  robots.txt of other hosts it links to, 30 seconds for each.
- Fix: a page whose Firecrawl render took longer than the time for a page was counted twice in `stats.pages_fetched`. A page
  now gets the Firecrawl time limit on top of its own 30 seconds, and what a try adds after its time is up is dropped.
  With Firecrawl on, a page can therefore take up to 75 seconds after its download (30 before), and a crawl can return
  about 95 seconds or more after its time budget (about 50 before) at default settings.

## 2.5.5 — Dec 2026

- Fix: memory of a finished crawl is freed. Before, every crawl stayed in memory until the server restarted (more than half
  a megabyte for a crawl of six small pages), so a server that ran for a long time could run out of memory.
  One case is left: when a site never answers a request and keeps the connection open, that crawl is freed only once the
  site closes the connection.
- Note on 2.5.4: when a page is so slow that the time budget runs out, pages two or more levels below it that waited for it
  are not fetched. `stats.stopped` is `time_budget` then.

## 2.5.4 — Dec 2026

- Fix: `mode: "crawl"` no longer misses pages near `max_depth`. A page that was first found by a longer path, for example
  because the page with the shorter path answered slowly, kept the longer depth, so its links could be left out without a
  notice. A page is now fetched only when no unfinished page can still link to it by a shorter path. When a page answers
  slowly, pages two or more levels below it wait for it, so such a crawl can take longer.
- Fix (jobs only): after a restart, a job whose journal has a damaged line could miss pages, because later lines leave out
  links that the damaged one held. The journal is now used up to the damaged line, and the pages after it are fetched again.

## 2.5.3 — Dec 2026

- Fix: a crawl near its page limit no longer pauses a second or more on pages whose links are already queued. A site with
  exactly `max_pages` pages could take several seconds longer than needed.
- Release: the tests for arm64 run on a real arm64 machine. Under emulation Node crashed, which stopped the 2.5.2 images.
- The image check on `main` waits for the release of a newly pinned version. It still fails when a released image is missing.

## 2.5.2 — Dec 2026 (no images were published; use 2.5.3)

- Fix: `stats.stopped` is `max_pages` exactly when the page limit left at least one page the crawl had found untried. It
  could be `null` although pages were left out (404 pages used places and the start page came through Firecrawl), or
  `max_pages` although every page was fetched (a menu repeats links, or a site has exactly `max_pages` pages). An untried
  page counts even if robots.txt would refuse it, because robots.txt can be read only when the page is tried.
- Fix: `mode: "sitemap"` applies `include_patterns` and `exclude_patterns` before `max_pages`. Before, a sitemap that lists
  other pages first could use up the limit, and matching pages were missed. A URL listed twice counts once.

## 2.5.1 — Dec 2026

- Fix: an HTML page answered with 404, 410 or another 4xx is now a failure (`http_404`), as in browser mode, and no longer
  a record. Its links are not followed. If Firecrawl gets the real page, that page is still the record. A crawl that meets
  such pages now reports `partial` instead of `ok`.
- Fix: a crawl no longer goes over `max_pages`. A resumed job, or a crawl with a page recovered through Firecrawl, could
  fetch up to `concurrency` - 1 pages too many. `stats.stopped` is also `max_pages` when error pages used part of the limit.
- Page capture: a page that is too large as plain HTML but is then rendered and stored is no longer also counted as not stored.
- Reading `FIRECRAWL_URL` no longer uses a regular expression with quadratic run time (code scanning alert 1). Only the
  server's own settings reached it, never a request or a crawled page.
- Tests and build only: a failing browser test now fails the browser image build.

## 2.5.0 — Dec 2026

- New, **off by default**: jobs that survive a restart. With `CRAWL_JOBS_DIR` set, `POST /v1/jobs` crawls in the background
  and `GET /v1/jobs/:id` returns the progress and the result. After a restart a job continues with the pages it had not
  finished; page, time and Firecrawl limits cover the whole job. Without the setting nothing changes. See docs/JOBS.md.
- Vehicle status: "Not currently available", "Not in stock", "No longer for sale", "Sale pending", "Off the market" and
  similar are now read as sold. Text already read as sold still is (#37, in part).
- SECURITY.md records the open `css-what` and `domutils` advisories: no fixed version fits `cheerio`'s ranges yet.

## 2.4.1 — Dec 2026

- Security: the HTML parser `parse5` is pinned to 8.1.1 through an npm override (was 7.3.0, pulled in by `cheerio`). It
  fixes a published high-severity denial of service in the parser that reads browser-rendered and Firecrawl-rendered
  pages. Pages fetched over plain HTTP are parsed by `htmlparser2` instead.
- Dependencies: Crawlee 4.0.1 (`@crawlee/cheerio`, `@crawlee/core`, `@crawlee/http-client`, `@crawlee/impit-client`,
  `@crawlee/playwright`), Playwright 1.66.0 and proxy-chain 3.0.4. Supersedes Dependabot #49, #50 and #51.

## 2.4.0 — Dec 2026

- Crawlee 4.0.0 (replaces 3.18.2): `@crawlee/cheerio`, `@crawlee/core`, `@crawlee/playwright` 4.0.0, plus
  `@crawlee/http-client` and `@crawlee/impit-client`. Code moved to the 4.0 API: the browser pool is built with
  `playwrightBrowserPool()` (same guard proxy, incognito pages and device options), and page captures read the raw
  response from the HTTP client instead of a CheerioCrawler subclass. Node 22.15.0 or later is now required
  (`engines.node`). Tests: 88 pass on Node, 92/92 in the browser image. Supersedes Dependabot #41.
- Fix (#36): when `mode=map` filters leave no mapped URLs, the report now says the crawl fell back to the start URLs,
  and docs/FIRECRAWL.md explains that a site whose map failed is skipped when another map call returns URLs.
- Docs and Komodo examples pinned to 2.4.0 (2.4.0-browser for browser mode); README Integrations adds PageVet, which
  reads JavaScript-built pages through crawlee-server or Firecrawl (`--via`).

## 2.3.2 — Dec 2026

- Security: the address guard also refuses IPv4-mapped and IPv4-compatible IPv6 addresses written in hex or in the
  dotted form Node's resolver uses (`::ffff:7f00:1`, `::127.0.0.1`) that hide a private or metadata IPv4 address.
- Fix: Firecrawl rendering and `mode=map` work again. Firecrawl removed its `/v1` endpoints (they answer
  `ENDPOINT_REMOVED`; seen on the self-hosted server from 2026-12-10), so every Firecrawl render and map call failed
  and pages fell back to plain HTTP. crawlee-server now calls `POST /v2/scrape` and `POST /v2/map` (same request bodies, plus `maxAge: 0` so renders are never served from Firecrawl v2's cache;
  `/v2/map` returns links as `{ url }` objects, already accepted). The test Firecrawl now answers `/v1` as removed.

- Test: a regression test proves the browser guard proxy resolves every outgoing HTTP and CONNECT connection through
  its vetted DNS lookup and never connects to an answer that turns private after the host check (DNS rebinding).
  It fails if a proxy-chain release stops honouring `dnsLookup`, so dependency bumps such as proxy-chain 3.x are covered.
- CI: "Verify deployed image" no longer fails on a pull request that pins a version before its release is published:
  it skips with a notice only when the registry answers "manifest unknown" (any other registry error still fails), and
  runs again when the pin reaches `main` (push trigger), after the release workflow succeeds, and by hand.

- DEPLOYMENT.md: the Firecrawl section now links to the fork's operating guide for deploying, rebuilding and
  smoke-testing Firecrawl, and keeps only the crawlee-server settings and the `/healthz` check.

- Docs and Komodo examples pinned to 2.3.1 (2.3.1-browser for browser mode); the browser image check (`browser-capture`)
  runs on pull requests too and prints `refused` and the `browser` block.
- README: the integration is SerpVet (public, linked), not "Evidence Search, not yet public".

## 2.3.1 — Dec 2026

### Fixed
- Browser mode refused every real page with `non_public_peer` (found by the published-image check on 2.3.0-browser).
  Crawlee's browser pool launches Chromium through a local proxy, so `response.serverAddr()` always reports
  `127.0.0.1`. The fixture tests did not catch it because the test host is allow-listed, which skipped that check.
  The standard (light) image is not affected.

### Changed
- The address guard in browser mode now works at connect time. Chromium sends all its traffic, loopback included, through a
  guard proxy in the server process (proxy-chain). The proxy checks every host and port before connecting, including
  redirect hops and WebSocket tunnels, and resolves DNS itself so the connection goes to the vetted address (no
  DNS-rebinding gap). A redirect to a private address is now prevented, not only detected afterwards. The route and
  post-load hop checks stay; the peer-address check is removed. `browser.blocked_connections` counts refused
  connections. `CRAWL_PROXY_URL` in browser mode is chained behind the guard proxy.
- `proxy-chain` 2.7.1 is now a direct dependency (it was already installed through Crawlee).

## 2.3.0 — Nov 2026

### Added
- Browser mode: `render: "browser"` fetches pages with Chromium through Crawlee's `PlaywrightCrawler`, with
  `device: "desktop" | "mobile" | "tablet"` (Playwright descriptors Desktop Chrome, Pixel 7 and Galaxy Tab S9: screen
  size, user agent, scale and touch). Records get `fetched_via: "browser"` and `device`; responses get a `browser`
  block. Same queue, limits, robots.txt and extraction as the other modes. See [docs/BROWSER.md](docs/BROWSER.md).
- Address guard on everything the browser loads: each request is checked before it leaves (`page.route()`); after the
  load every requested URL, including redirect hops, and the IP address actually connected to are checked again, and a
  non-public hop refuses the whole page (`non_public_hop`, `non_public_peer`). WebSockets closed, service workers
  blocked, WebRTC limited to proxied UDP.
- Browser captures: with `capture: true` the rendered DOM is stored and hashed like other captures; metadata adds
  `device` and `user_agent` (also returned by `GET /v1/captures/:id/meta`), with `fetch_method: "browser"`.
- Browser image `ghcr.io/j-zulick/crawlee-server:<version>-browser` (Dockerfile target `browser`, Chromium headless
  shell, `CRAWL_BROWSER=true`), published for amd64 and arm64 next to the unchanged light image. Its build runs the
  browser tests on amd64. Sized in `deploy/komodo/compose.browser.yaml` and the `browser` profile of `compose.yaml`:
  2 GB memory, 1 GB shared memory, init process, 512 MB `/tmp`, 512 processes.
- Settings `CRAWL_BROWSER`, `CRAWL_BROWSER_MAX_CONCURRENCY`, `CRAWL_BROWSER_TIMEOUT_SECS`, `CRAWL_BROWSER_SETTLE_MS`,
  `CRAWL_BROWSER_EXECUTABLE`. `/healthz` reports `browser` (`false`, or the device list).
- CI: a `browser` job runs the tests with Chromium (browser tests required, coverage thresholds checked); the required
  `tests` check now includes it. The docker job also builds the browser image. `verify-image.sh` has a
  `VARIANT=browser` check (manual run until the pins move to 2.3.0).

### Changed
- Dependencies: `@crawlee/playwright` 3.18.2 and `playwright` 1.65.1 (loaded only in browser mode). `npm audit` shows
  no new advisory: the existing minimatch advisory via `@crawlee/*` now also lists the browser packages.
- README status table: browser mode is demonstrated in 2.3.0 (it was labelled "Proposed (v2.1)", but 2.1.0 shipped
  without it); durable jobs move to 2.4.0.

## 2.2.1 — Nov 2026

- Non-HTML responses (e.g. a JSON 404) are reported as `failures: [{ url, error: "http_<status>" | "non_html" }]` instead of `$ is not a function`; extraction is skipped for them.
- `url_refused` (400) now lists the refused start URLs and the guard's reason in `refused`; no resolved IPs are returned.
- Docs: Komodo stack example (deploy/komodo/compose.yaml) and deployment guide.

## 2.2.0 — Nov 2026

### Added
- Page captures: `capture: true` stores the raw page body exactly as received (or Firecrawl's rendered HTML) with its
  SHA-256, fetch time, final and requested URL, status, content type, fetch method, `client_id` and `crawl_id`.
  Records gain `capture_id`, `sha256` and `fetched_at`. Off by default. See [docs/CAPTURE.md](docs/CAPTURE.md).
- Settings `CRAWL_CAPTURE_DIR`, `CRAWL_CAPTURE_DEFAULT`, `CRAWL_CAPTURE_MAX_BYTES`, `CRAWL_CAPTURE_MAX_TOTAL_BYTES`,
  `CRAWL_CAPTURE_TTL_DAYS`; expired captures are swept at startup and hourly.
- Client identity: `client_id` is an HMAC-SHA-256 of the bearer token; `resolveClient(request)` and a constant-time,
  fail-closed `ownsCapture` live in `src/client.mjs`. Rotating the token orphans older captures (see docs/CAPTURE.md).
- `GET /v1/captures/:id` (raw bytes, `X-Capture-*` headers, sandbox/nosniff/attachment headers) and
  `GET /v1/captures/:id/meta`, limited to the client that made the crawl. Unknown, expired and foreign ids give the same
  404; malformed ids give 400; the SHA-256 is rechecked on every read (500 `capture_corrupt` on mismatch). Reads skip the
  crawl queue and are limited by `CRAWL_CAPTURE_READS_PER_MIN` (60).
- Capture metadata carries an HMAC-SHA-256 `mac` keyed from the server token; edited metadata (including a replaced
  body with a matching edited `sha256`) gives 500 `capture_corrupt`.
- `test/captures.security.test.mjs`: tamper and cross-client tests; threat model in SECURITY.md.
- `compose.yaml` mounts a `crawlee-captures` volume; the root filesystem stays read-only.


## 2.1.0 — Nov 2026

Hardening and test coverage; no API changes.

### Security
- A crawl whose start URL redirects to a loopback host is now refused (covered by a test).

### Tests
- Crawl request errors and queue overflow on the API.
- Crawl page and time budget stops.
- Sitemap index discovery through child sitemaps.
- Firecrawl timeout and error responses, recording a limitation on failure.
- `/v1/crawl` response shape validated against a JSON schema.
- Coverage script with thresholds, a badge and a test README.

### Changed
- CI: a stable `tests` check gates on the whole Node matrix.
- Deployment guide is host-agnostic; Node base image bumped to 26-bookworm-slim.

## 2.0.0 — Nov 2026

A rebuild of the 2025 prototype into one service.

### Added
- `POST /v1/crawl` with a bearer token; `GET /healthz` reports version, Firecrawl and robots settings.
- Modes `page`, `crawl`, `sitemap`, `map`; profiles `generic` and `vehicle`.
- Firecrawl integration: rendering for JavaScript-built pages (`render=auto|always|never`), recovery of pages that
  fail over plain HTTP, `mode=map` discovery, a per-crawl render budget, and `fetched_via` on every record.
- Per-field provenance (`extractor`), `missing_required`, VIN check digit (vehicle profile).
- SSRF guard on every start, followed, redirected and Firecrawl-final URL.
- Offline test suite (fixture site, fake Firecrawl) that also runs inside the Docker build.
- CI on Node 22, 24 and 26, secret scan, CodeQL, Dependabot; tagged releases publish multi-arch GHCR images with an
  SBOM, provenance and an attestation.

### Changed
- Node 26 (LTS) image, Crawlee 3.18, Cheerio 1.2, zod 4; CI tests Node 22, 24 and 26. Express and the per-script crawlers are gone.
- Deploys pull a pinned image tag; CI no longer logs in to the server.

### Removed
- `/crawl/basic`, `/crawl/advanced`, `/crawl/custom` (replaced by `POST /v1/crawl`).

## 1.0.0 — Aug 2025

First prototype: an Express API around Crawlee's CheerioCrawler with basic, advanced and configurable crawlers,
a Docker image on GHCR and a Komodo deployment.
