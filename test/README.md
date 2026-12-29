# Tests

The suite is offline: it starts a local fixture site (`fixture-site.mjs`) and a fake Firecrawl API, so no internet or
Firecrawl instance is needed. It uses Node's built-in test runner (`node:test`); there are no extra dependencies.

## Run

```bash
npm ci
npm test                                  # all tests
node --test test/service.test.mjs         # one file
node --test --test-name-pattern=ssrf test/*.test.mjs   # tests whose name matches
npm run check                             # syntax check of src/*.mjs, then the tests
scripts/check-local.sh                    # before every push: the CI checks without Docker or a browser
```

## Files

| File | Covers |
|---|---|
| `service.test.mjs` | HTTP API, crawl modes, limits, extraction, SSRF guard |
| `firecrawl.test.mjs` | Rendering, blocked-page recovery, `mode=map`, render budget (fake Firecrawl) |
| `crawl-response.test.mjs` | Response shape against `crawl-response.schema.json` |
| `capture.test.mjs` | Page captures: byte-identical body and SHA-256, redirects, size caps, unwritable directory, atomic writes (SIGKILL mid-write), TTL sweep |
| `captures.security.test.mjs` | Tamper (edited, truncated, deleted, swapped bodies; edited metadata), cross-client ownership, 401s, path traversal, no page content in logs or `/healthz` |
| `browser.test.mjs` | Browser mode: settings, validation, device descriptors, address-guard decisions, the guard proxy (private hosts, ports, rebinding DNS, a real 403) (always run); device views, JavaScript-only listings, private redirect/subresource/WebSocket blocking and browser captures (need Chromium, skipped without it) |
| `jobs.test.mjs` | Durable jobs: the real server killed and restarted in the middle of a job, damaged journals, limits across restarts, ownership, caps, off by default |
| `address-guard.test.mjs` | Plain HTTP mode connects only to an address that was checked: a name whose answer turns private at any lookup, one lookup per connection, unchanged requests, TLS, a proxy setting |
| `stop-anywhere.test.mjs` | A crawl that ends at each stage (sitemap, map, robots.txt, page, Firecrawl render) because the server stops, its process is killed, its answer is due or its caller leaves; addresses in `not_tried` |
| `hostile-pages.test.mjs` | 52 hostile page shapes (very deep, very wide, repeated containers, huge attributes): `/healthz` stays under a second, the crawl answers in time, the pages beside it are returned |
| `dockerfile.test.mjs` | A failing test fails the image build: the exit code of the test steps in the `Dockerfile` (run with stubs, no Docker) |
| `image-limits.mjs` | Not part of `npm test`, needs Docker: the built browser image with 2 GB of memory keeps its own memory level while idle and nothing of 12,000 health checks (a server made to keep 256 bytes of each is noticed), reads a page that unpacks to 1 GB without a restart, and answers its crawl when it is stopped. CI's `docker` job runs it, and the check after each release |
| `image-tools.mjs` | Not part of `npm test`, needs Docker: a built image holds no npm, corepack, yarn or pnpm. CI's `docker` job runs it on both images, and the check after each release on the published ones |
| `fixture-site.mjs` | Helper, not a test: the local site the crawls run against |

## Browser tests

The crawl tests in `browser.test.mjs` need Chromium and skip without it. To run them:

```bash
npx playwright install --only-shell chromium      # or: CRAWL_BROWSER_EXECUTABLE=/path/to/chrome
CRAWL_BROWSER_REQUIRED=1 node --test test/browser.test.mjs   # fails instead of skipping if no browser launches
```

CI's `browser` job and the browser image build run them with `CRAWL_BROWSER_REQUIRED=1`.

## Coverage

```bash
npm run coverage
```

This runs the same tests with Node's built-in coverage for `src/**` and fails if a total falls below:

| Metric | Minimum | At introduction |
|---|---|---|
| Lines | 95% | 98.9% |
| Functions | 85% | 89.1% |
| Branches | 70% | 77.0% |

The thresholds sit a little under the current numbers so normal changes don't trip them. Raise them in the `coverage`
script in `package.json` when coverage improves; don't lower them to land a change, add tests instead. The README badge
is static and states the line threshold, so update it if you change that number. The thresholds assume the browser
tests ran (without Chromium, `src/crawl.mjs`'s browser path is not covered). CI's `browser` job runs `npm run coverage`
with Chromium. Needs Node 22.8 or newer.

## Add a test

1. Put it in an existing `*.test.mjs` file, or create `test/<topic>.test.mjs` (the `test/*.test.mjs` glob finds it).
2. Use `node:test` and `node:assert/strict`, ES modules, as the existing files do.
3. Crawl the fixture site, never a real one. Extend `fixture-site.mjs` if you need a new page, and stub Firecrawl with
   the fake used in `firecrawl.test.mjs`.
4. Run the file, then `npm run coverage`.
