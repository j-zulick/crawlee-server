# Browser mode and device views (2.3.0; use 2.3.1 or later)

`render: "browser"` fetches every page of a crawl with Chromium, through Crawlee's `PlaywrightCrawler`, emulating one
device. Use it when you need the page as a specific kind of visitor sees it: a phone layout, a tablet layout, or the
DOM after scripts run, with a hash-checked copy of what was rendered.

It needs the browser image, `ghcr.io/j-zulick/crawlee-server:<version>-browser` (Chromium headless shell included,
`CRAWL_BROWSER=true` set). The light image has no browser and answers 400 `browser_not_configured`.

## Request

```json
{ "start_urls": ["https://example.com/listings"], "mode": "page", "render": "browser", "device": "mobile", "capture": true }
```

| Field | Values | Default |
|---|---|---|
| `render` | `browser` | (`auto` when omitted) |
| `device` | `desktop`, `mobile`, `tablet`; only with `render: "browser"` | `desktop` |

Everything else works as in other modes: `mode` (`page`, `crawl`, `sitemap`, and `map` when Firecrawl is configured),
`include_patterns`, `selectors`, `profile`, limits and robots.txt. Firecrawl is not used to render pages in browser
mode.

## Devices

Each device is a Playwright device descriptor. All three are Chromium-based, so the user agent matches the browser that
actually renders the page.

| `device` | Descriptor | Viewport | Touch | Mobile user agent |
|---|---|---|---|---|
| `desktop` | Desktop Chrome | 1280 × 720 | no | no |
| `mobile` | Pixel 7 | 412 × 839, scale 2.625 | yes | yes |
| `tablet` | Galaxy Tab S9 | 640 × 1024, scale 2.5 | yes | no (Android tablet) |

The exact user agent is returned in the response (`browser.user_agent`) and stored with each capture. Devices are
emulated (screen size, user agent, device scale, touch), not physical devices. As on a real phone, a page without a
`<meta name="viewport">` tag is laid out at a 980 px width on `mobile` and `tablet`.

## Response

Records fetched this way have `fetched_via: "browser"` and `device`. The response adds:

```json
"browser": { "device": "mobile", "user_agent": "Mozilla/5.0 (Linux; Android 14; Pixel 7) …", "pages_rendered": 1,
             "blocked_requests": 0, "blocked_connections": 0, "blocked_websockets": 0, "pages_refused": 0 }
```

With `capture: true`, the stored body is the rendered DOM (`page.content()`, UTF-8) that extraction used, and the
capture metadata has `fetch_method: "browser"`, `rendered: true`, `device` and `user_agent` (see [CAPTURE.md](CAPTURE.md)).
The rendered DOM is what the browser built, not the bytes the site sent; use a plain HTTP capture for those.

Errors: 400 `browser_not_configured` (light image), 400 `device_requires_render_browser`, 400
`device_must_be_desktop_mobile_or_tablet`, 503 `browser_unavailable` (Playwright could not be loaded).

## Address guard

The same rule as every other fetch path (no private, loopback, link-local, metadata or CGNAT address), applied to
everything the browser loads, not only the start page:

1. **At connect time (2.3.1).** Chromium is launched with a guard proxy running inside the crawl's own process, and with
   Chromium's built-in loopback bypass removed, so every connection it opens goes through the proxy: page requests,
   HTTPS and WebSocket tunnels, and redirect hops. The proxy checks each host and port with the same rules as
   `checkUrl()` before connecting, resolves DNS itself and connects only to the vetted address, so a DNS answer that
   changes between check and connection (rebinding) cannot reach a private address. A refused connection is never
   opened; `browser.blocked_connections` counts them, and a page whose load needed one is listed in `refused` as
   `non_public_hop`.
2. **Before each request.** Every request the page makes (document, scripts, images, XHR, fetch, frames) also passes
   through `page.route()` and `checkUrl()`. A refused request is aborted before it leaves; the page is kept because
   nothing was fetched, and `browser.blocked_requests` counts it.
3. **After the load.** Every URL the browser requested, including each redirect hop, is checked again (the model of
   SerpVet's Camoufox reader). Any non-public hop refuses the whole page: no record, no capture, no content.
4. **Side channels.** WebSockets are closed (`blocked_websockets`), service workers are blocked so `route()` sees every
   request, WebRTC is limited to proxied UDP, and DNS prefetch and background networking are off.

The final URL must also stay on the start URLs' hostnames, as in other modes. The peer address Chromium reports
(`response.serverAddr()`) is not used: it is always the local proxy. With `CRAWL_PROXY_URL`, the guard proxy checks the
host and then chains to that proxy, which resolves the name itself.

Tested in `test/browser.test.mjs`: a redirect to a private host is refused by the guard proxy before it connects, a
private image is blocked while the page is kept, a WebSocket is closed, the guard proxy refuses private hosts, ports and
rebinding DNS answers, and a page whose responses all report the local proxy as their peer still passes.

## Running it

- Memory 2 GB, shared memory 1 GB, an init process (`init: true`), `/tmp` 512 MB, about 512 processes:
  [`deploy/komodo/compose.browser.yaml`](../deploy/komodo/compose.browser.yaml) or the `browser` profile in
  [`compose.yaml`](../compose.yaml). The light image stays at 768 MB.
- `CRAWL_BROWSER_MAX_CONCURRENCY` (2, max 8): pages rendered at once. Each Chromium page needs roughly 200–400 MB.
- `CRAWL_BROWSER_TIMEOUT_SECS` (30): navigation timeout. `CRAWL_BROWSER_SETTLE_MS` (3000): extra wait for the network
  to go idle after `load`, for pages that fill in data late.
- `CRAWL_BROWSER_EXECUTABLE`: use another Chromium or Chrome binary (tests use this with an installed Chrome).
- The browser image answers every request the light image does, so a stack that needs browser mode can switch images
  without other changes.
