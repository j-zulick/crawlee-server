# crawlee-server: bounded Crawlee crawler behind a token-protected HTTP API.
#
# Two images from one file:
#   default target  -> ghcr.io/j-zulick/crawlee-server:<version>          light: plain HTTP + Firecrawl, no browser
#   --target browser -> ghcr.io/j-zulick/crawlee-server:<version>-browser  adds Chromium for render=browser (2.3.0)
# Both leave out npm, which the Node base image brings: the server never runs it, and its packages have advisories of their own.
FROM node:26-bookworm-slim AS build
# Crawlee's autoscaler reads memory via `ps`; slim images lack it.
RUN apt-get update && apt-get install -y --no-install-recommends procps && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
# node_modules/domutils is a link into vendor/, so every stage needs that folder too.
COPY vendor ./vendor
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
COPY src ./src
COPY test ./test
# examples/ is needed by test/example-client.test.mjs; it stays in this stage and is not shipped.
COPY examples ./examples
# The full test suite runs inside the build (offline fixtures only): an image that fails it is never produced.
# One file at a time: several files at once starve each other on a small build machine, and tests of time limits then fail.
# The browser crawl tests skip here (no Chromium in this stage); the browser target runs them.
# A build for another processor runs under QEMU, which crashes in Node's compiler ("Illegal instruction"), so there the
# tests are left out. The release workflow first runs them on a real arm64 machine, with TESTS=all.
ARG BUILDPLATFORM
ARG TARGETPLATFORM
ARG TESTS=native
RUN if [ "$TESTS" = "all" ] || [ "$BUILDPLATFORM" = "$TARGETPLATFORM" ]; then node --test --test-concurrency=1 test/*.test.mjs; fi

# ---- browser image: the same app plus Playwright's Chromium headless shell ----
FROM node:26-bookworm-slim AS browser
ARG BUILDPLATFORM
ARG TARGETPLATFORM
ARG TESTS=native
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
WORKDIR /app
# Copying from `build` makes this target depend on it, so on a native build the full suite has passed before Chromium is added.
COPY --from=build /app/node_modules ./node_modules
COPY package.json package-lock.json NOTICES.md LICENSE ./
COPY vendor ./vendor
RUN apt-get update && apt-get install -y --no-install-recommends procps \
 && npx --no-install playwright install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* /root/.cache /tmp/* \
      /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
COPY src ./src
# Browser crawl tests against the installed Chromium, on the same condition as the suite above. They must run, not skip
# (CRAWL_BROWSER_REQUIRED=1). `&&` before the cleanup: with `;` a failing test would not fail the build.
COPY test /tmp/test
RUN if [ "$TESTS" = "all" ] || [ "$BUILDPLATFORM" = "$TARGETPLATFORM" ]; then \
      cd /app && cp -r /tmp/test ./test && CRAWL_BROWSER_REQUIRED=1 node --test --test-concurrency=1 test/browser.test.mjs test/own-process.test.mjs test/stop-anywhere.test.mjs; \
    fi && rm -rf /app/test /tmp/test
RUN mkdir -p /var/lib/crawlee-captures /var/lib/crawlee-jobs && chown node:node /var/lib/crawlee-captures /var/lib/crawlee-jobs
# HOME=/tmp: Chromium writes its profile and crash files under HOME and /tmp; the root filesystem stays read-only.
ENV NODE_ENV=production CRAWL_BIND=0.0.0.0 CRAWL_PORT=8794 CRAWLEE_PERSIST_STORAGE=false CRAWLEE_STORAGE_DIR=/tmp/crawlee \
    CRAWL_CAPTURE_DIR=/var/lib/crawlee-captures CRAWL_BROWSER=true HOME=/tmp
USER node
EXPOSE 8794
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:8794/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.mjs"]

# ---- light image (default target, last so `docker build .` keeps producing it) ----
FROM node:26-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends procps \
 && rm -rf /var/lib/apt/lists/* /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx
ENV NODE_ENV=production CRAWL_BIND=0.0.0.0 CRAWL_PORT=8794 CRAWLEE_PERSIST_STORAGE=false CRAWLEE_STORAGE_DIR=/tmp/crawlee
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY package.json NOTICES.md LICENSE ./
COPY vendor ./vendor
COPY src ./src
# Capture and job directories: owned by `node` so named volumes mounted here are writable under the read-only root.
# Jobs stay off until CRAWL_JOBS_DIR is set.
RUN mkdir -p /var/lib/crawlee-captures /var/lib/crawlee-jobs && chown node:node /var/lib/crawlee-captures /var/lib/crawlee-jobs
ENV CRAWL_CAPTURE_DIR=/var/lib/crawlee-captures
USER node
EXPOSE 8794
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:8794/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "src/server.mjs"]
