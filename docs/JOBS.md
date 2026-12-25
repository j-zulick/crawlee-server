# Durable jobs

A job is a crawl that runs in the background and survives a server restart. `POST /v1/crawl` keeps its connection open
and loses everything if the server stops; a job is written to disk first, and after a restart it continues with the pages
it had not finished. **Off by default:** without `CRAWL_JOBS_DIR` the `/v1/jobs` routes answer 404 and nothing is written.

## Use

Set `CRAWL_JOBS_DIR` to a writable directory that outlives the container, such as a volume. The images have
`/var/lib/crawlee-jobs`, owned by the `node` user, for this.

```bash
curl -s localhost:8794/v1/jobs -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"start_urls":["https://books.toscrape.com/"],"max_pages":50}'
# 202 {"job_id":"<48 hex>","status":"queued"}
curl -s localhost:8794/v1/jobs/<job_id> -H "Authorization: Bearer $TOKEN"
```

The body is the same as for `POST /v1/crawl`, and bad requests get the same 400 answers before anything is stored.

| `status` | Meaning |
|---|---|
| `queued` | waiting for its turn |
| `running` | crawling; `progress` has `pages_done` and `records` |
| `finished` | `result` is the same object `POST /v1/crawl` returns, including its own `status` (`ok`, `partial`, …) |
| `failed` | `error` says why: `url_refused`, `browser_unavailable`, `crawl_failed`, `restart_limit`, `job_store_write_failed`, or a request that the current settings no longer allow |

`restarts` counts how often a restart interrupted the job.

| Answer | When |
|---|---|
| 400 `invalid_job_id` | the id is not 48 lowercase hex characters |
| 404 `job_not_found` | unknown, expired, or another client's job (one identical answer) |
| 429 `jobs_full` | `CRAWL_JOBS_MAX_QUEUED` jobs are waiting or running |
| 429 `job_store_full` | `CRAWL_JOBS_MAX_STORED` jobs are kept; results are never dropped early to make room |
| 503 `jobs_unavailable` | the directory is missing or can't be written |

| Variable | Default | |
|---|---|---|
| `CRAWL_JOBS_DIR` | — | turns jobs on |
| `CRAWL_JOBS_MAX_QUEUED` | 10 | unfinished jobs accepted at once |
| `CRAWL_JOBS_MAX_STORED` | 100 | all jobs kept, finished ones included |
| `CRAWL_JOBS_TTL_DAYS` | 7 | how long a finished job is kept |

## Design

**Problem.** A deploy or crash in the middle of a crawl loses up to `CRAWL_MAX_SECONDS` of work, and the caller only sees
a dropped connection.

**A journal per job, one line per finished page.** (A page that robots.txt refuses or that redirects to another host can
have a second line, with the links tried in its place.) When a page is done, one line is appended and flushed to disk. It holds
what that page added: its record, failures, refusals, counts, the links it queued and those left out for the page limit (at most `max_pages` + 1000 different ones per job, in mode `crawl` with their addresses). After a restart the lines are
replayed through the same code that applied them the first time, so the report is built the same way. The pages still to do are
the start URLs and queued links that have no line of their own.

- A page is either fully in the journal or not at all. A page that was in progress at the stop is fetched again, so a site can
  see a page twice, but the result holds it once.
- A line cut off by a crash is ignored, and its page is fetched again.
- A duplicate listing whose original was not finished is fetched again with it.
- For `sitemap` and `map`, the discovered URLs are saved, so discovery is not repeated once it has finished.

**Limits carry over.** Pages, time, the Firecrawl budget and `crawl_id` continue from the journal, so a restart does not
give a job more than one crawl's allowance. Time the server was down does not count. A Firecrawl render that was
in progress at the stop is not counted, so each restart can add a few renders to the budget. The current server settings apply after
a restart, and every address is checked again before its host is contacted, robots.txt included
(if DNS does not answer yet, the job waits up to 15 seconds for it).

**One crawl at a time still holds.** Jobs and `POST /v1/crawl` share the same slot in arrival order. A waiting job does not
take one of the `CRAWL_MAX_QUEUED` places.

**A job that kills the server stops being retried.** After 3 starts in a row without one more finished page it fails with
`restart_limit`.

**Damaged files.** A damaged journal line and all lines after it are ignored, and their pages are fetched again;
what those lines had used of the page, time and Firecrawl limits is then not counted. A job whose file or journal can't be read (also a
link, pipe or file over 100 MB) is logged as `job_unreadable`, left in place and answered with 404; other jobs are not affected.
A job that failed with `job_store_write_failed` keeps what it had saved and is tried again after the next restart.

**Files.** In `CRAWL_JOBS_DIR`, mode 0600: `<job_id>.job.json` (request, owner), `<job_id>.journal` and
`<job_id>.result.json`. The first and last are written under a temporary name, flushed and renamed. The job file is on disk
before the 202 is sent.

### Alternatives not chosen

- **Start the crawl again from zero.** Much simpler, but it repeats up to 300 fetches and can never finish if restarts
  come faster than the crawl.
- **Crawlee's own disk storage.** It keeps the queue but not the records, counts and refusals, so the two could disagree after
  a crash.
- **SQLite or Redis.** Another dependency or service for data that one process writes and reads.

### Limits

- One server per directory. Two servers sharing it would run the same job twice.
- There is no list or cancel route. A job is bounded by the same limits as any crawl.
- Job files are not signed. Someone who can write to the directory can change a result or a queued request, though every
  address is still checked before it is fetched. Keep the volume private.
- For `render=browser`, `blocked_connections` in the report counts only the connections blocked since the last restart.
- A new token gives a new owner: jobs made under the old one still run but can no longer be read, and expire after the TTL.
