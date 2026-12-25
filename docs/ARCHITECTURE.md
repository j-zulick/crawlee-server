# Architecture

One crawl request = one fresh, in-memory Crawlee run in a process of its own. No shared queue, no disk state, nothing kept after the reply.
The exception is a durable job, which is off by default ([JOBS.md](JOBS.md)).

```mermaid
sequenceDiagram
  participant C as Client
  participant S as crawlee-server
  participant W as Target site
  participant F as Firecrawl (optional)
  C->>S: POST /v1/crawl (bearer token)
  S->>S: validate, SSRF-check start URLs
  opt mode=map
    S->>F: POST /v2/map
    F-->>S: site URLs (same host kept)
  end
  loop each queued page (≤ max_pages, ≤ concurrency)
    S->>S: SSRF check (before fetch and after redirects)
    S->>W: GET (plain HTTP, robots.txt respected unless disabled)
    alt page looks JavaScript-built, a listing page has no listing, or the fetch failed
      S->>F: POST /v2/scrape (rawHtml)
      F-->>S: rendered HTML + final URL (SSRF-checked, must stay on site)
    end
    S->>S: extract (JSON-LD → microdata → selectors), enqueue same-site links
  end
  S-->>C: records + stats + firecrawl block + refused/failures + limitations
```

## Design choices

**HTTP first, Firecrawl when needed.** Most catalogue and listing pages are server-rendered; fetching them with a
browser costs seconds and hundreds of MB each. `render=auto` sends a page to Firecrawl only when its HTML has almost
no visible text but runs scripts, shows a "please enable JavaScript" notice, has an empty app root, or (for listing
pages) yields no listing. JSON-LD blocks are data, not code, so they never trigger a render. A per-crawl budget caps the
cost. Every record carries `fetched_via` so a caller can see what the rendering cost bought.

**Crawlee owns the crawl; Firecrawl only fetches.** Queue, depth, limits, robots.txt, SSRF checks and extraction stay
in one place whichever way a page was fetched, so results look the same either way.

**One process per crawl.** The server process takes requests, keeps the line and answers `/healthz`; `src/isolate.mjs` starts a
child process (`src/crawl-child.mjs`) for each crawl. A page can keep JavaScript busy for minutes or unpack to gigabytes, and
only another process can end that. The child sends a sign of life every second and each finished page as a journal line, the
same lines a durable job uses. When it goes silent, uses too much memory, dies or the answer is due, the server kills it and all
it started, Chromium included. With one page open, that page is the cause: it is recorded as a failure and a new child
goes on with the rest. After a crash or for memory, which earlier pages can have filled, it is first tried again. With several open, the next children read one page at a time, which finds the page. After eight stops, or
without time left, the report is made from the lines. A start costs about 0.4 s and 100 MB.

**Provenance per field.** The vehicle profile records which method found each field (`jsonld`, `microdata`,
`selector`) and which required fields are missing. Missing fields are the signal that a site changed its markup
("extractor drift") or needs a model-based fallback.

**Browser mode is a separate image and an explicit choice.** `render=browser` swaps the plain-HTTP crawler for
Crawlee's `PlaywrightCrawler` with one emulated device (`desktop`, `mobile`, `tablet`); the queue, limits, robots.txt
and extraction are the same code. Chromium lives only in the `-browser` image, so the light image stays small and its
768 MB limit holds. The address guard runs on every request the browser makes, then rechecks redirect hops and the
connected IP after the load ([BROWSER.md](BROWSER.md)).

**Captures are opt-in and separate from jobs.** With `capture: true` the raw page, its SHA-256 and fetch time are
written to a volume during the crawl ([CAPTURE.md](CAPTURE.md)). They do not depend on crawl or job state, and a
capture problem degrades the response to `partial` instead of failing the crawl.

**Durable jobs replay a journal.** With `CRAWL_JOBS_DIR` set, a job writes one line per finished page and a restarted server
replays those lines through the same code that built the report, then crawls the rest ([JOBS.md](JOBS.md)). Without it, no
crawl state touches the disk.

**Fail closed on addresses, fail soft on fetches.** A private, loopback, link-local, metadata or CGNAT address is
refused at every hop, including the URL Firecrawl reports after rendering and every request the browser makes in
browser mode. Plain HTTP requests connect through a small local SOCKS5 server (`src/address-guard.mjs`), and Chromium through a
local proxy: each looks the name up once and connects to the address it checked. A failed fetch or Firecrawl outage becomes
a listed failure; the crawl still returns what it has.

**Bounded by default.** 300 pages, 5 concurrent, 150 s and one crawl at a time per instance (2 queued, then 429).
Run more instances for more throughput.
