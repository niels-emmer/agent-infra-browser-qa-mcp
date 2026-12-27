# Architecture

browser-qa-mcp is one Node 22 process in one Docker container. It exposes an MCP server over Streamable HTTP for agents to inspect and screenshot web pages. It persists nothing.

## Components

```
agent (MCP client)
   │  POST /mcp  (Authorization: Bearer <token>, JSON-RPC 2.0)
   ▼
┌─────────────────────────────── browser-qa-mcp process ────────────────────────────────┐
│ server.ts (Express)                                                                    │
│  request log ─ hardening headers ─ bearer gate ─ /healthz ─ /openapi.json ─ / ─ /mcp   │
│        │                                                                               │
│        ▼                                                                               │
│ mcp.ts  McpServer (fresh per request, stateless) ── zod schemas/descriptions           │
│        │                                                                               │
│        ▼                                                                               │
│ capture.ts  inspect_page · screenshot · evaluate · a11y · run_flow   (help in mcp.ts)   │
│        │  precheck URL ─ semaphore (MAX_CONCURRENCY 1-2) ─ fresh BrowserContext        │
│        ▼                                                                               │
│ browser.ts  single headless Chromium (lazy)                                            │
│        │  --proxy-server=127.0.0.1:<port> --proxy-bypass-list=<-loopback>              │
│        │  --host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1                     │
│        ▼                                                                               │
│ proxy.ts  egress proxy: url-policy.checkUrl() on EVERY request (incl. redirects),     │
│           DNS resolve + validate all IPs → connect to the pinned validated IP          │
│        │                                                                               │
│        ▼                                                                               │
│ url-policy.ts  scheme/credentials/hostname/CIDR/IP checks (net.BlockList)              │
└────────────────────────────────────────────────────────────────────────────────────────┘
                              │
                              ▼
            public internet + allowed LAN (ALLOWED_CIDRS; none by default)
```

### Request flow

1. Express logs the request (method, path, status, duration — no headers/query), sets hardening headers, parses JSON (1 MB cap).
2. The bearer gate rejects everything except `GET /healthz` with `401` and the suite body `{"error":"unauthorized","message":"a valid Authorization: Bearer token is required"}` (constant-time digest compare; no `WWW-Authenticate`).
3. `POST /mcp` builds a fresh `McpServer` + `StreamableHTTPServerTransport` (`sessionIdGenerator: undefined`, `enableJsonResponse: true`), connects and handles the request, then closes both. There are no sessions.
4. Tool handlers validate input with zod, then call `CaptureService`.
5. `CaptureService` pre-checks the URL with the policy (fail fast, no browser), acquires the concurrency semaphore (queue with timeout), creates a fresh `BrowserContext` (viewport, colour scheme, `serviceWorkers: "block"`, no storage reuse), installs a `page.route` guard for the redirect cap, navigates, collects, and closes the context in `finally` (plus a watchdog that closes it if the call exceeds its budget).
6. The browser talks only to the egress proxy. The proxy calls `url-policy.checkUrl()` for every HTTP request, CONNECT tunnel and WebSocket upgrade, resolves DNS itself and connects to the validated IP. A policy block answers `403` with `x-browser-qa-blocked: 1`; a blocked top-level navigation (e.g. a redirect to metadata) becomes a `url_blocked` tool error.

### Why an egress proxy

Checking the URL once in Node before `page.goto()` is not enough:

- **Redirects** can point anywhere; the browser follows them.
- **DNS rebinding** can answer the pre-check with a public IP and the browser's own resolution with a private one.
- **Subresources** (scripts, images, fetch) are separate requests the caller never names.

With a proxy as the only egress path, every one of those is a fresh policy check, and the connection is pinned to the IP that passed. `--host-resolver-rules` + `--proxy-bypass-list=<-loopback>` remove the browser's ability to bypass the proxy (including for loopback).

## Tool surface

Six tools: `help` (the usage guide, served by `mcp.ts`), `inspect_page`, `screenshot`, `evaluate`, `a11y`, `run_flow`. `initialize` also carries a short `instructions` string. `console` and `network` are folded into `inspect_page` (console errors/warnings, failed requests, optional `include_requests`) to keep the surface small and orthogonal — see `docs/decision-log.md` D2.

Screenshots return both an MCP image content block and JSON metadata (dimensions read from the PNG IHDR). PNG dimensions are parsed without a dependency.

## Statelessness

- No database, no volume, no cookies, no login/session support in v1.
- Each tool call = one browser context, destroyed afterwards. Nothing carries between calls.
- Each `POST /mcp` = one MCP server/transport. No session IDs.

## Limits and failure modes

| Concern | Control |
| --- | --- |
| Concurrent browser memory | `MAX_CONCURRENCY` (default 1, max 2), `QUEUE_TIMEOUT_MS` → `server_busy` |
| Per-call CPU/wall time | per-call timeout (default 30 s, max 60 s) + context watchdog |
| Redirect chains | `MAX_REDIRECTS` (5) via `page.route` guard |
| Response size | `MAX_RESPONSE_BYTES` (10 MB) in the proxy |
| Capture memory | caps on console, failed requests, requests, evaluate result (64 KB), screenshot (10 MB), a11y (50 KB), steps (12) |
| Container memory/pids/CPU | compose: `mem_limit 1g`, `pids_limit 256`, `cpus 1.0` |
| Browser crash | `disconnected` handler clears the browser; next call relaunches |

## Container

- Base `node:22-bookworm-slim`; runtime installs Chromium headless shell + OS deps at `/ms-playwright`.
- Non-root uid/gid 10001, `read_only: true`, `/tmp` tmpfs (`HOME=/tmp` so Chromium's profile/cache go there), `cap_drop: ALL`, `no-new-privileges`.
- `--no-sandbox` is required (the Chromium sandbox is unusable under these constraints); accepted risk AR-1 in the threat model.
- Container `agent-infra-browser-qa-mcp` (image `agent-infra-browser-qa-mcp:latest`), own bridge network `agent-infra-browser-qa-mcp-net` (compose service `browser-qa-mcp`); the host port is published only on the host's LAN IP (`192.0.2.10` in the example) (`${PORT:-8794}` → container `8794`). Not on `proxy-net`, not behind nginx-proxy-manager. `init: true` reaps any orphaned Chromium children.
- Healthcheck: `GET /healthz` never launches the browser, so the container reports healthy before the first tool call.
