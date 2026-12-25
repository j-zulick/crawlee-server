# crawlee-server

[![ci](https://github.com/j-zulick/crawlee-server/actions/workflows/ci.yml/badge.svg)](https://github.com/j-zulick/crawlee-server/actions/workflows/ci.yml)
[![codeql](https://github.com/j-zulick/crawlee-server/actions/workflows/codeql.yml/badge.svg)](https://github.com/j-zulick/crawlee-server/actions/workflows/codeql.yml)
[![coverage: ≥95% lines](https://img.shields.io/badge/coverage-%E2%89%A595%25%20lines-brightgreen.svg)](test/README.md#coverage)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**TL;DR:** a self-hosted crawling API. Give it a site and get back structured records instead of raw HTML.
[Crawlee](https://crawlee.dev) handles the fast, bounded crawl; [Firecrawl](https://github.com/firecrawl/firecrawl)
renders the pages that need JavaScript or block plain requests, and an optional browser mode renders pages in Chromium
as a desktop, phone or tablet. Every record says where each field came from and how
the page was fetched. One container, one token, safe against requests to private addresses.

- **What:** `POST /v1/crawl` → records (title, text, schema.org product data, your own CSS fields, or vehicle listings).
- **Why:** browser-only scrapers are slow and costly; plain HTTP misses JavaScript-built pages. This uses plain HTTP
  first and Firecrawl only where it is needed, and tells you which pages needed it.
- **Who:** anyone collecting a catalogue, listing set or docs section from a known site: research and SEO tooling,
  data pipelines, AI agents that need clean records rather than page dumps.

**Running it for real:** [deployment guide](DEPLOYMENT.md) (pinned image, health check, upgrade and rollback) ·
[Komodo stack example](deploy/komodo/compose.yaml)

## Try it in 2 minutes

```bash
docker run -d --name crawlee-server -p 127.0.0.1:8794:8794 \
  -e CRAWL_TOKEN="$(openssl rand -hex 32 | tee crawl.token)" \
  ghcr.io/j-zulick/crawlee-server:2.7.2

curl -s localhost:8794/v1/crawl -H "Authorization: Bearer $(cat crawl.token)" -H 'Content-Type: application/json' -d '{
  "start_urls": ["https://books.toscrape.com/catalogue/category/books/poetry_23/index.html"],
  "include_patterns": ["https://books.toscrape.com/catalogue/*_*/index.html"],
  "exclude_patterns": ["**/category/**"],
  "selectors": { "price": ".price_color", "availability": ".availability" },
  "max_pages": 8
}' | jq '.stats, .records[0]'
```

Add Firecrawl for JavaScript-heavy sites (see [docs/FIRECRAWL.md](docs/FIRECRAWL.md)):

```bash
docker run ... -e FIRECRAWL_URL=https://your-firecrawl.example -e FIRECRAWL_API_KEY_FILE=/run/secrets/firecrawl.key ...
# then, for example:
#   { "start_urls": ["https://www.groupon.com/travel/luxury"], "render": "auto", "max_pages": 5 }
```

Browser mode with device views (2.3.0) needs the `-browser` image, which adds Chromium (see
[docs/BROWSER.md](docs/BROWSER.md)):

```bash
docker run -d --init --shm-size 1g --memory 2g ... ghcr.io/j-zulick/crawlee-server:2.7.2-browser
# then, for example:
#   { "start_urls": ["https://example.com/listings"], "mode": "page", "render": "browser", "device": "mobile" }
```

Keep `max_pages` small when you point it at someone else's site.

## How it works

```mermaid
flowchart LR
  A[POST /v1/crawl] --> B[Validate + SSRF check]
  B --> C[Crawlee queue<br/>page / crawl / sitemap / map]
  C --> D[Plain HTTP fetch<br/>CheerioCrawler]
  D -->|looks JavaScript-built,<br/>or no listing found| F[Firecrawl /v2/scrape<br/>rendered HTML]
  D -->|blocked / failed| F
  C -.->|mode=map| M[Firecrawl /v2/map]
  D --> E[Extract: JSON-LD → microdata → selectors]
  F --> E
  E --> R[Records + per-field provenance<br/>+ fetched_via]
```

Crawlee owns the queue, limits, robots.txt, SSRF checks and extraction. Firecrawl only fetches. More in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Request

| Field | Default | Meaning |
|---|---|---|
| `start_urls` | required | 1–10 pages to start from; the crawl stays on these hostnames |
| `mode` | `crawl` | `page` (start URLs only), `crawl` (follow links, depth ≤ 3), `sitemap` (`/sitemap.xml`), `map` (Firecrawl site map) |
| `render` | `auto` | `auto` (Firecrawl only when needed), `never`, `always` (these need `FIRECRAWL_URL`), or `browser` (Chromium, `-browser` image; see [docs/BROWSER.md](docs/BROWSER.md)) |
| `device` | `desktop` | with `render: "browser"`: `desktop`, `mobile` or `tablet` (screen size, user agent and touch per device) |
| `profile` | `generic` | `generic` or `vehicle` |
| `include_patterns` / `exclude_patterns` | — | globs; `*` = one path segment, `**` = anything |
| `selectors` | — | named CSS selectors to return as fields (generic) or to override fields (vehicle) |
| `max_pages`, `max_depth`, `concurrency` | 50, 2, 3 | capped by the server limits below. `max_depth` counts the fewest clicks from a start URL |
| `answer_seconds` | — | how long the caller waits, 20 or more: the answer comes within this time when it is shorter than `CRAWL_ANSWER_SECONDS`. Ask for a few seconds less than your own time limit |
| `capture` | `false` | `true` stores the raw page for each record and adds `capture_id`, `sha256` and `fetched_at` to it (see [docs/CAPTURE.md](docs/CAPTURE.md)) |

The response has `status`, `stats`, `records`, `failures`, `refused` (with reasons), `not_tried`, a `firecrawl` block (pages
rendered, blocked pages recovered, failures), a `browser` block in browser mode (device, user agent, pages rendered,
requests blocked by the address guard) and `limitations`. A page that answers with an HTTP error (404, for example) is a
failure, never a record. `stats.stopped` is `max_pages` when the page limit left a page the crawl had found untried,
`time_budget` when time ran out, `stalled`, `memory` or `crashed` when the crawl broke down and could not go on,
`report_full` when the pages read reached 40 MB,
`server_stopping` when the server was stopped, and otherwise `null`. A page still being read when the answer was due is a failure with the
error `not_finished`. A page that hung or overfilled the crawl's process is a failure too (`page_stalled`,
`page_out_of_memory`, `page_crashed`), and the other pages are still read.

Every page the crawl knew of is accounted for: it was read, or it is in `failures`, `refused` or `not_tried` (each lists 50 at
most; `stats` has the totals). `not_tried` gives a `reason`: `page_limit`, or what stopped the crawl. `status` is `ok` only when nothing went
wrong: with `partial` some page failed, was not tried for another reason than `max_pages`, or could not be rendered.

Errors from `POST /v1/crawl`:

| Status | Meaning |
|---|---|
| 400 `browser_not_configured` | `render: "browser"` on the light image; use the `-browser` image |
| 400 `device_requires_render_browser` / `device_must_be_desktop_mobile_or_tablet` | `device` without browser mode, or an unknown device |
| 503 `browser_unavailable` | browser mode is on but Playwright could not be loaded |
| 429 `busy` | another crawl is running and the line is full, or this request waited too long in it; try again after `retry_after_s` |
| 503 `server_stopping` | the server is restarting; try again after `retry_after_s` |
| 504 `crawl_timed_out` | the crawl was stuck when its answer was due (`CRAWL_ANSWER_SECONDS`) |
| 400 `url_refused` | one or more start URLs failed the address guard. `refused` lists each one as `{ "url", "reason" }` (reasons such as `private_address`, `private_host`, `dns_failed`, `port_not_allowed`, `scheme_not_allowed`, `credentials_in_url`, `invalid_url`); `reason` repeats the first. No IP addresses are returned, and nothing is crawled |

## Reading captures

`GET /v1/captures/:id` returns the stored raw page with its original `Content-Type` and the headers
`X-Capture-SHA256`, `X-Capture-Fetched-At`, `X-Capture-URL` and `X-Capture-Crawl-Id`. It also sets
`Content-Security-Policy: sandbox`, `X-Content-Type-Options: nosniff` and `Content-Disposition: attachment`.
`GET /v1/captures/:id/meta` returns the metadata as JSON only (the cheaper call for a hash check). Both need the
bearer token and only work for the client whose token made the crawl.

| Status | Meaning |
|---|---|
| 401 | missing or wrong token |
| 400 `invalid_capture_id` | the id is not 48 lowercase hex characters |
| 404 `capture_not_found` | unknown, expired or owned by another client (one identical answer) |
| 429 `rate_limited` | more than `CRAWL_CAPTURE_READS_PER_MIN` reads (default 60) per client per minute |
| 500 `capture_corrupt` | the stored bytes no longer match their SHA-256; no body is returned |

Reads do not use the one-crawl-at-a-time slot. Details: [docs/CAPTURE.md](docs/CAPTURE.md).

## Jobs that survive a restart

Off by default. With `CRAWL_JOBS_DIR` set, `POST /v1/jobs` takes the same body as `/v1/crawl`, answers 202 with a `job_id`
and crawls in the background; `GET /v1/jobs/:id` returns the progress and then the result. If the server restarts, the job
continues with the pages it had not finished. Details, limits and error codes: [docs/JOBS.md](docs/JOBS.md).

## Status

The reference deployment runs as a Komodo stack with a pinned image tag (see [DEPLOYMENT.md](DEPLOYMENT.md)).

| Feature | State |
|---|---|
| Bounded crawl (page / crawl / sitemap), limits, one crawl at a time with a small queue | **Demonstrated:** tests in `test/service.test.mjs` |
| Generic records: title, description, text, schema.org product, named CSS fields | **Demonstrated** |
| Vehicle listings: JSON-LD → microdata → selectors, per-field `extractor`, VIN check digit | **Demonstrated:** offline fixture site, ≥ 98% field accuracy asserted |
| Firecrawl rendering (`render=auto/always`), blocked-page recovery, `mode=map`, render budget | **Demonstrated** against a fake Firecrawl API in `test/firecrawl.test.mjs` |
| SSRF guard: private, loopback, link-local, metadata and CGNAT addresses refused, including after redirects and for Firecrawl's final URL | **Demonstrated** |
| Browser mode (`render=browser`) with `desktop` / `mobile` / `tablet` device views, connect-time address guard on everything the browser loads, rendered-DOM captures | **Demonstrated** from 2.3.1 (the 2.3.0 browser image refuses every page; use 2.3.1+): `test/browser.test.mjs` against Chromium in CI and the browser image build, and the [published-image check](.github/workflows/verify-release-image.yml) rendering a public page as `mobile` |
| Firecrawl against a live self-hosted instance | **Locally verified:** see [CHANGELOG](CHANGELOG.md) |
| Durable jobs that survive restarts (`/v1/jobs`) | **Demonstrated:** tests in `test/jobs.test.mjs` that kill and restart the server in the middle of a job. **Off by default:** set `CRAWL_JOBS_DIR` ([docs/JOBS.md](docs/JOBS.md)) |
| Hash-checked page captures (`capture: true`): raw body, SHA-256, fetch time | **Demonstrated:** tests in `test/capture.test.mjs` and a [published-image check](https://github.com/j-zulick/crawlee-server/actions/runs/45897364296) that read back a captured fixture page from a writable volume with a read-only root |

## Server settings

| Variable | Default | |
|---|---|---|
| `CRAWL_TOKEN_FILE` or `CRAWL_TOKEN` | required | bearer token, 24+ characters |
| `CRAWL_MAX_PAGES` / `CRAWL_MAX_CONCURRENCY` / `CRAWL_MAX_SECONDS` | 300 / 5 / 150 | hard caps per crawl |
| `CRAWL_ANSWER_SECONDS` | `CRAWL_MAX_SECONDS` + 15, at most 86400 | `/v1/crawl` answers within this time after the request arrived, waiting in line included |
| `CRAWL_STALL_SECONDS` | 15 | a crawl process that is silent for this long is stopped |
| `CRAWL_MEMORY_MB` | 80% of the container's limit, or 1600 | a crawl process that uses more is stopped; also when the container as a whole passes 85% of its limit |
| `CRAWL_IGNORE_ROBOTS` | `false` | `true` turns robots.txt checks off; `/healthz` and every result say so |
| `CRAWL_PROXY_URL`, `CRAWL_USER_AGENT` | — | outbound proxy, user agent |
| `FIRECRAWL_URL`, `FIRECRAWL_API_KEY_FILE` | off | enable Firecrawl; the key is never logged or returned |
| `FIRECRAWL_MAX_RENDERS`, `FIRECRAWL_CONCURRENCY`, `FIRECRAWL_TIMEOUT_MS` | 25, 2, 45000 | Firecrawl budget per crawl |
| `CRAWL_BROWSER` | `false` | `true` turns on `render=browser` (set in the `-browser` image) |
| `CRAWL_BROWSER_MAX_CONCURRENCY`, `CRAWL_BROWSER_TIMEOUT_SECS`, `CRAWL_BROWSER_SETTLE_MS` | 2, 30, 3000 | browser pages at once, navigation timeout, extra wait for network idle |
| `CRAWL_BROWSER_EXECUTABLE` | — | another Chromium/Chrome binary instead of Playwright's |
| `CRAWL_CAPTURE_DIR` | — | writable directory for page captures; without it `capture: true` returns `partial` |
| `CRAWL_CAPTURE_DEFAULT` | `false` | `true` captures when a request omits `capture` |
| `CRAWL_CAPTURE_READS_PER_MIN` | 60 | capture reads per client per minute |
| `CRAWL_JOBS_DIR` | — | writable directory for durable jobs; without it `/v1/jobs` does not exist |
| `CRAWL_JOBS_MAX_QUEUED` / `CRAWL_JOBS_MAX_STORED` / `CRAWL_JOBS_TTL_DAYS` | 10 / 100 / 7 | unfinished jobs, all kept jobs, days a finished job is kept |
| `CRAWL_CAPTURE_MAX_BYTES` / `CRAWL_CAPTURE_MAX_TOTAL_BYTES` / `CRAWL_CAPTURE_TTL_DAYS` | 5000000 / 1073741824 / 30 | per-page cap, total cap, retention |

## Security

- Bind it to localhost or a private network; `/healthz` is the only route without the token. It shows the version, the
  settings in use, the crawl counts and memory in MB, when Firecrawl last rendered a page and why it last failed to, and nothing else about what was crawled.
- Container: read-only filesystem, no Linux capabilities, memory/CPU/process limits (see `compose.yaml`). The
  `-browser` image needs 2 GB, 1 GB of shared memory and an init process; the light image stays at 768 MB.
- Report issues privately: [SECURITY.md](SECURITY.md).

## Integrations

- **HTTP:** anything that can POST JSON.
- **[SerpVet](https://github.com/j-zulick/serpvet)** (a self-hosted search and research engine): its gateway exposes
  this service to AI clients as the MCP tools `crawl_site` and `crawl_inventory`.
- **[PageVet](https://github.com/j-zulick/pagevet)** (a scanner for text in web pages aimed at AI models): it can read
  JavaScript-built pages through crawlee-server or Firecrawl (its `--via` option) before scanning them.

## Develop

```bash
npm ci && npm test          # offline: fixture site + fake Firecrawl, no internet needed (Node 22, 24 or 26)
npx playwright install --only-shell chromium   # optional: runs the browser-mode tests too (skipped without Chromium)
npm run coverage            # same tests plus a coverage report; fails under the thresholds (see test/README.md)
docker build -t crawlee-server .   # the build runs the tests too
docker build --target browser -t crawlee-server:browser .   # browser image; its build runs the browser tests
```

## History, credits and AI assistance

First built and deployed in 2025 as a small Express prototype; rebuilt in Nov 2026 as this service (see
[CHANGELOG.md](CHANGELOG.md)). Built on Crawlee (Apache-2.0), Cheerio (MIT) and zod (MIT): [NOTICES.md](NOTICES.md).
Who did what, including AI assistance: [docs/CONTRIBUTIONS.md](docs/CONTRIBUTIONS.md).
