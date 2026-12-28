<!-- agent-infra:browser-qa-mcp:start -->
# browser-qa-mcp — when your agent should use it

browser-qa-mcp is a shared headless-browser QA service: it loads a URL in a fresh headless Chromium context and reports status, console errors, failed requests, screenshots, accessibility snapshots, evaluated JavaScript and small interaction flows. This block is the always-on usage contract — copy it into your agent's global instructions (see [INSTALL.md](INSTALL.md)).

## When to use

- Any UI change, rendered-page check, web deployment verification, or client-side bug — not for pure backend/CLI/library work.
- Start with `inspect_page(url)` (status, console errors, failed requests), then `a11y`, `screenshot`, `evaluate`, or `run_flow`.
- Check mobile (~390px) and desktop (~1280px) where layout matters.
- Respect the SSRF policy: private ranges need `ALLOWED_CIDRS` on the server; never bypass it. Target the local dev server or the deployed URL.

## Tool flow

1. `inspect_page(url, viewport?, wait_until?, wait_for_selector?, timeout_ms?, include_requests?)` — does the page load cleanly? Returns `{status, title, final_url, console:{errors,warnings}, page_errors, failed_requests, timing_ms}`; `include_requests` adds the request list with statuses.
2. `a11y(url, …)` — Playwright ARIA accessibility snapshot of the page body (structure, roles, names) without a screenshot.
3. `screenshot(url, viewport?, full_page?, selector?, color_scheme?, …)` — PNG as MCP image content + metadata; default viewport 1440x900.
4. `evaluate(url, expression, …)` — run a JavaScript expression in the page and return its JSON-serialisable result (capped at 64 KB). No Node.js or filesystem access.
5. `run_flow(steps[], …)` — up to 12 ordered steps (`goto`, `click`, `fill`, `press`, `wait_for`, `evaluate`, `screenshot`) in one fresh context; stops at the first failed step.
6. `help` — the full guide.

## Rules

- **Never claim a page was checked without it.** If the service is unavailable, say "rendered check: not possible" and report the gap.
- **Respect the SSRF policy** — private ranges are denied unless allow-listed on the server; never work around it.
- Every call is stateless: a fresh browser context, no cookies or login carried over.
- Check mobile (~390px) and desktop (~1280px) where layout matters.

## If browser-qa-mcp is not connected

Say "rendered check: not possible" and do not claim the page was verified. Report the gap and use your fallback (ask the user, or verify what you can without a browser).
<!-- agent-infra:browser-qa-mcp:end -->
