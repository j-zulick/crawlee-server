# Third-party notices

- **Crawlee** (`@crawlee/cheerio`, `@crawlee/core`, `@crawlee/playwright`): Apache License 2.0, © Apify Technologies s.r.o. https://github.com/apify/crawlee
- **cheerio**: MIT License. https://github.com/cheeriojs/cheerio
- **domutils**, **domhandler**: BSD 2-Clause License. https://github.com/fb55/domutils, https://github.com/fb55/domhandler (`vendor/domutils` re-exports both)
- **zod**: MIT License. https://github.com/colinhacks/zod
- **proxy-chain** (`proxy-chain`): Apache License 2.0, © Apify Technologies s.r.o. https://github.com/apify/proxy-chain
- **Playwright** (`playwright`): Apache License 2.0, © Microsoft Corporation. https://github.com/microsoft/playwright
- **Chromium** (headless shell, in the `-browser` image only, downloaded by Playwright at build time): BSD-style and other
  open-source licenses, © The Chromium Authors. https://www.chromium.org/

All code in `src/` and `test/` (2.0) was written for this project from the libraries' public documentation and schema.org definitions.

Firecrawl (https://github.com/firecrawl/firecrawl, AGPL-3.0) is used only as a separate network service through its
HTTP API; none of its code is included here.
