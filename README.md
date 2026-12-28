# browser-qa-mcp

A shared headless-browser QA service for AI agents. Examples use `192.0.2.10` as a placeholder for your server's LAN address. It exposes an **MCP server over Streamable HTTP** (`POST /mcp`) so OpenCode sessions and NanoClaw agents can verify web pages and UI changes: screenshots, console errors, failed network requests, accessibility snapshots, JavaScript evaluation and small interaction flows.

Part of the [agent-infra](https://github.com/niels-emmer/agent-infra) suite (port 8794; the suite's TypeScript member — Node 22 + Playwright, no Rust kit). It follows the same LAN-only, bearer-token, `/healthz` + `/openapi.json` + `/mcp` contract, the same `INSTALL.md` prompt/offboarding, and the same `agent-infra-browser-qa-mcp` container naming as the five Rust services.

Agents are the users. There is no UI and no login. The service is **LAN-only, bearer-token protected, and stateless** — every tool call takes a URL, runs in a fresh browser context, and returns compact structured JSON (plus PNG image content for screenshots).

## Tools (MCP)

| Tool | What it does |
| --- | --- |
| `help` | Onboarding and usage guide (start here). |
| `inspect_page` | Load a URL and report `{status, title, final_url, console:{errors,warnings}, page_errors, failed_requests, timing_ms}`. `include_requests` adds the request list with statuses. One call answers "does this page load cleanly?" |
| `screenshot` | PNG screenshot as MCP image content + metadata (width, height, bytes). Default 1440×900; supports `full_page`, `selector`, `color_scheme`. |
| `evaluate` | Run a JavaScript expression in the loaded page; returns a JSON-serialisable result (e.g. `document.querySelector('#services').dataset.ssr === undefined`). |
| `a11y` | Playwright ARIA accessibility snapshot of the page body. |
| `run_flow` | Up to 12 ordered steps (`goto`, `click`, `fill`, `press`, `wait_for`, `evaluate`, `screenshot`) in one fresh context; returns per-step results and screenshots. |

`console` and `network` are folded into `inspect_page` (`console`, `failed_requests`, optional `include_requests`) to keep the tool surface small.

**When to use:** any UI change, rendered-page check, web deployment verification, or client-side bug — not for pure backend/CLI/library work. Start with `inspect_page`, then `a11y` / `screenshot` / `evaluate` / `run_flow`; check mobile (~390px) and desktop (~1280px) where layout matters. The always-on contract is [AGENT-USAGE.md](AGENT-USAGE.md) (mirrored in the MCP `instructions` and tool descriptions).

## HTTP endpoints

| Method & path | Auth | Purpose |
| --- | --- | --- |
| `GET /healthz` | none (the only unauthenticated path) | Liveness probe: `{status:"ok", version, uptime_s}` |
| `POST /mcp` | `Authorization: Bearer <token>` | MCP Streamable HTTP (JSON-RPC 2.0), stateless |
| `GET /openapi.json` | Bearer | OpenAPI 3.1 document + `x-mcp-tools` schemas |
| `GET /` | Bearer | Service info JSON: `{service, version, description, docs, mcp, openapi, health}` |
| `GET`/`DELETE /mcp` | Bearer | `405` — no server-side sessions |

The full agent-facing contract (tool schemas, result shapes, curl + MCP client examples) is in [API.md](API.md). Raw `curl` calls to `/mcp` need `Accept: application/json, text/event-stream` (required by the MCP Streamable HTTP transport).

## Stack

- Node 22, TypeScript (compiled with `tsc`)
- Playwright with headless Chromium (headless shell only) 
- Official MCP SDK (`@modelcontextprotocol/sdk`) Streamable HTTP transport
- Express 5, zod 4
- One container, no database, no persistent state

## Quick start (local development)

```sh
npm ci
npx playwright install --only-shell chromium
cp .env.example .env            # set MCP_TOKEN=$(openssl rand -hex 32)
set -a; . ./.env; set +a
npm run dev                     # listens on :8794
curl -fsS http://127.0.0.1:8794/healthz
```

Required: `MCP_TOKEN` (or `MCP_TOKEN_FILE`) of at least 16 characters — the service **refuses to start** without it.

Optional local fixture pages (used by the test-suite):

```sh
npm run fixture                 # prints the fixture URL
```

## Configuration

All configuration is environment variables (see [.env.example](.env.example)):

| Variable | Default | Notes |
| --- | --- | --- |
| `MCP_TOKEN` / `MCP_TOKEN_FILE` | — (required) | Bearer token. `MCP_TOKEN_FILE` wins when both are set. Fail-closed. |
| `LAN_IP` | `192.0.2.10` | Host LAN address the compose port binding publishes on; override in `.env`. |
| `PORT` | `8794` | Container listens on this port; host port comes from compose `${PORT:-8794}`. |
| `BIND_HOST` | `0.0.0.0` | Keep `0.0.0.0` inside the container; LAN-only binding is enforced by compose `ports:`. |
| `ALLOWED_CIDRS` | — (empty) | Private ranges allowed in addition to the public internet (e.g. `192.168.1.0/24`). Denied by default. |
| `DENIED_CIDRS` | — | Extra denied ranges (wins over `ALLOWED_CIDRS`). |
| `ALLOWED_HOSTS` | — | Hostnames allowed despite private IPs (exact or `*.example.com`). Loopback still requires an explicit `ALLOWED_CIDRS` entry. |
| `MAX_CONCURRENCY` | `1` | Browser contexts at once (1–2). Extra calls queue up to `QUEUE_TIMEOUT_MS`. |
| `DEFAULT_TIMEOUT_MS` / `MAX_TIMEOUT_MS` | `30000` / `60000` | Per-call timeout budget. |
| `MAX_REDIRECTS` | `5` | Redirect chain cap (enforced per request). |
| `MAX_RESPONSE_BYTES` | `10485760` | Per-response cap in the egress proxy. |
| `MAX_CONSOLE_MESSAGES`, `MAX_FAILED_REQUESTS`, `MAX_REQUESTS` | `50`, `50`, `100` | Capture caps. |
| `MAX_EVALUATE_RESULT_BYTES`, `MAX_SCREENSHOT_BYTES`, `MAX_SNAPSHOT_CHARS` | `65536`, `10485760`, `50000` | Output caps. |
| `MAX_FLOW_STEPS` | `12` | `run_flow` step cap. |
| `IGNORE_HTTPS_ERRORS` | `false` | TLS verification toggle. |
| `PUBLIC_BASE_URL` | `http://$BIND_HOST:$PORT` | Advertised in `/openapi.json`. |
| `DEBUG_LOGGING` | `false` | Verbose JSON logs. |

## URL / SSRF policy

This is a browser-execution and SSRF surface, so the URL policy is enforced twice:

1. **Before navigation** (in the tool handler) — `http:`/`https:` only, no credentials in the URL, hostname syntax checked, every resolved IP checked.
2. **On every browser request** (in the egress proxy) — Chromium is launched with `--proxy-server` pointing at an in-process forward proxy, `--proxy-bypass-list=<-loopback>` and a host-resolver rule that makes direct DNS fail. The proxy re-runs the full policy (including DNS re-resolution) for every HTTP request, CONNECT tunnel and WebSocket upgrade — so redirects and DNS rebinding cannot bypass it. The connection is pinned to the validated IP.

Policy precedence: always-denied → `DENIED_CIDRS` → `ALLOWED_HOSTS` → `ALLOWED_CIDRS` → default-private-deny → public-internet.

- **Always denied** (config cannot override): `169.254.0.0/16` (incl. `169.254.169.254` metadata), `0.0.0.0/8`, `224.0.0.0/4`, `240.0.0.0/4`, `fe80::/10`, `fd00:ec2::254/128`, `ff00::/8`, `::/96` (IPv4-compatible IPv6), `::ffff:0:0:0/96` (IPv4-translated), NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, `100::/64`.
- **Denied by default unless allow-listed**: loopback, RFC1918, CGNAT, IPv6 ULA, TEST-NET/documentation ranges.
- **Allowed by default**: public internet; private ranges only when listed in `ALLOWED_CIDRS` (e.g. `192.168.1.0/24`).
- IPv4-mapped IPv6 (`::ffff:127.0.0.1`) is normalised to IPv4 before checking; IPv4-compatible (`::127.0.0.1`) and IPv4-translated forms are always denied. If a hostname resolves to multiple addresses and **any** is denied, the URL is rejected.
- `ALLOWED_HOSTS` opens private hosts (e.g. an internal name resolving to `10.x`) but never loopback or always-denied ranges; `DENIED_CIDRS` wins over both `ALLOWED_HOSTS` and `ALLOWED_CIDRS`.

The service adds no credentials, cookies or caller-supplied request headers in v1, and there is no header-injection feature. The browser itself forwards page-originated headers (e.g. a header set by the page's own `fetch`) to the target as any browser would. Every request, including redirects and subresources, goes through the egress proxy; the proxy pins the `Host` header to the validated target.

## Docker / deployment

```sh
cp .env.example .env    # set MCP_TOKEN
docker build -t agent-infra-browser-qa-mcp:latest .
docker compose up -d
```

The compose file defines container `agent-infra-browser-qa-mcp` (image `agent-infra-browser-qa-mcp:latest`), binds only `${LAN_IP}` from `.env` (example `192.0.2.10:${PORT:-8794}:8794`; never `0.0.0.0`), uses its own bridge network (`agent-infra-browser-qa-mcp-net`), and runs the container hardened: non-root (uid 10001), `read_only` rootfs with a `tmpfs` at `/tmp`, `cap_drop: ALL`, `no-new-privileges`, memory/pid/CPU limits, healthcheck and `restart: unless-stopped`.

The server deploy flow (pre-built `linux/amd64` image shipped via `docker save | gzip` + `rsync` + `docker load`, because the host has no npm/GitHub access) is documented in [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).

## Testing

```sh
npm run lint        # ESLint
npm run typecheck   # tsc --noEmit (src + tests)
npm test            # 65 tests: unit (URL policy, auth incl. suite 401 body + GET /, limits, proxy) + real Chromium against local fixtures + MCP handshake (help tool, instructions, usage-contract triggers)
```

The tests prove, against a local fixture server: `inspect_page` returns status/title and detects a console error + failed requests; `screenshot` returns a real PNG (magic bytes + dimensions); `evaluate` returns expected JSON; `a11y` returns a non-empty snapshot; `run_flow` completes a click sequence and returns screenshots; the URL guard rejects `file:///etc/passwd`, `http://169.254.169.254/`, and redirects to metadata; loopback requests from a page go through the proxy and are blocked with 403 (proxy bypass disabled); the proxy itself refuses disallowed GET/CONNECT targets and caps response size; console/result caps, redirect cap, schema validation and auth-before-body-parse hold.

## Project layout

```
src/
  index.ts        entry point, signal handling
  config.ts       env parsing (fail-closed token), limits
  server.ts       Express app: auth gate, /healthz, /openapi.json, /, /mcp, JSON logs
  mcp.ts          McpServer wiring (instructions), tool schemas/descriptions (6 tools incl. help), tool docs
  capture.ts      inspect_page, screenshot, evaluate, a11y, run_flow
  browser.ts      Chromium lifecycle, stateless contexts
  proxy.ts        egress proxy: URL policy on every request, IP pinning
  url-policy.ts   URL validation + CIDR/IP policy (pure, testable)
  limits.ts       concurrency semaphore
  openapi.ts      OpenAPI 3.1 document (+ x-mcp-tools)
  logger.ts       structured JSON logs to stdout
test/             fixtures + unit/browser/MCP tests
docs/             ARCHITECTURE, DEVELOPMENT, DEPLOYMENT, decision-log, threat-model
```

## Documentation

- [INSTALL.md](INSTALL.md) — the "ask your agent to install it" prompt + manual steps
- [AGENT-USAGE.md](AGENT-USAGE.md) — when your agent should use it (always-on usage contract)
- [API.md](API.md) — agent-facing API contract
- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — how the pieces fit
- [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md) — local development
- [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) — server deployment and verification
- [docs/decision-log.md](docs/decision-log.md) — design decisions
- [docs/threat-models/browser-qa-mcp.md](docs/threat-models/browser-qa-mcp.md) — STRIDE threat model + accepted risks
- [AGENTS.md](AGENTS.md) — short working contract for coding agents

## License

MIT — see [LICENSE](LICENSE). Third-party dependencies are listed in [THIRD_PARTY.md](THIRD_PARTY.md).
