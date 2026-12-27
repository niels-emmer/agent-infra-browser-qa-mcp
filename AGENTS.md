# browser-qa-mcp — working contract

Shared headless-browser QA service exposing an MCP server over Streamable HTTP to agents (OpenCode, NanoClaw). LAN-only, bearer-token protected, stateless. No UI, no database.

Suite context: member of [agent-infra](https://github.com/niels-emmer/agent-infra) (port 8788; the only TypeScript member — no shared Rust kit). Suite conventions: https://github.com/niels-emmer/agent-infra/blob/main/docs/CONVENTIONS.md

## Commands

```sh
npm ci
npx playwright install --only-shell chromium   # local Chromium for the tests
npm run lint
npm run typecheck
npm test                                        # 62 tests incl. real Chromium + MCP handshake
npm run build && npm start                      # compiled dist/
npm run dev                                     # tsx watch
```

Run the server locally: `cp .env.example .env`, set `MCP_TOKEN`, `set -a; . ./.env; set +a; npm run dev`. It refuses to start without a token (≥16 chars).

## Architecture map

- `src/index.ts` — bootstrap, config, signals.
- `src/config.ts` — env parsing; fail-closed token (`MCP_TOKEN` / `MCP_TOKEN_FILE`); limits.
- `src/server.ts` — Express app: JSON request logs, hardening headers, bearer gate (**only `GET /healthz` is open**), `GET /openapi.json`, `POST /mcp` (stateless: fresh McpServer + StreamableHTTPServerTransport per request, `enableJsonResponse: true`), `GET`/`DELETE /mcp` → 405.
- `src/mcp.ts` — zod schemas + agent-facing descriptions + `McpServer.registerTool` for the 5 tools; `toolDocs()` feeds OpenAPI `x-mcp-tools`.
- `src/capture.ts` — tool implementations. Every call: pre-check URL with the policy → acquire semaphore → fresh BrowserContext → install redirect guard (`page.route`, aborts when redirect chain > `MAX_REDIRECTS`) → navigate → collect → close context.
- `src/browser.ts` — single lazily-launched Chromium; new context per call; owns the egress proxy.
- `src/proxy.ts` — in-process forward proxy (HTTP, CONNECT, WS upgrade). Validates every request against the policy, resolves DNS, pins the connection to the validated IP. Policy blocks return `403` + `x-browser-qa-blocked: 1` (the capture layer turns a blocked top-level navigation into `url_blocked`).
- `src/url-policy.ts` — pure URL/CIDR/IP policy with injectable resolver (unit-tested with no network).
- `src/limits.ts` — concurrency semaphore with queue timeout (`BusyError` → `server_busy`).
- `src/openapi.ts`, `src/logger.ts`, `src/version.ts`.

## Invariants / traps

- **Never** let Chromium reach the network directly. Launch args must keep `--proxy-server=http://127.0.0.1:<proxy>` and `--proxy-bypass-list=<-loopback>`. `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` makes direct DNS fail; **the `EXCLUDE 127.0.0.1` is required** or Chromium cannot reach the local proxy (`ERR_PROXY_CONNECTION_FAILED`).
- `ALLOWED_HOSTS` opens private hosts but NOT loopback (loopback needs `ALLOWED_CIDRS`); always-denied ranges (`::/96`, `::ffff:0:0:0/96`, metadata/link-local, NAT64, 6to4) can never be opened by config. `DENIED_CIDRS` wins over `ALLOWED_CIDRS` and `ALLOWED_HOSTS`.
- `MAX_REDIRECTS` counts HTTP 3xx hops only (via `page.route` + `redirectedFrom()`); meta-refresh / JS navigation loops are bounded by the call timeout instead. Click/evaluate navigations are not pre-checked — the proxy is the enforcement point for those.
- `--no-sandbox` is deliberate: the Chromium sandbox cannot work under `cap_drop ALL` + `no-new-privileges` + non-root. Accepted risk **AR-1** in `docs/threat-models/browser-qa-mcp.md` — do not remove container isolation controls.
- The URL policy is enforced twice (tool pre-check + proxy per request). Do not add a code path that navigates without the context proxy or before `precheck()`.
- Tests run against `test/fixture-server.ts` on `127.0.0.1`; test config sets `ALLOWED_CIDRS=127.0.0.0/8,192.0.2.0/24`. Default production config allows public internet only (no private CIDRs).
- `GET /healthz` is the only unauthenticated path. `/openapi.json` requires the bearer token too.
- Never log tokens, Authorization headers or query strings. Request logs log method/path/status/duration only.
- No persistent state: no SQLite, no volumes. Anything added that stores data needs a threat-model update and backup story.
- Docker image ships Chromium headless shell; the runtime has `read_only: true` and `/tmp` tmpfs (`HOME=/tmp`). Anything writing outside `/tmp` at runtime will fail in production.
- Start scripts/README/API.md must stay true; update them in the same change that alters a tool, arg or endpoint.

## Deploy (summary — full runbook in `docs/DEPLOYMENT.md`)

Server (`ssh server`, 192.0.2.10, user `deploy`) has no npm/GitHub access. Build `linux/amd64` on the Mac, `docker save | gzip`, `rsync` to `/home/deploy/docker/browser-qa-mcp/`, `docker load`, `docker compose up -d` (no `--build`). Token lives only in the host `.env` (mode 600) and `~/.config/opencode/browserqa.env` on the Mac.

## Git

- Public repo `niels-emmer/browser-qa-mcp`. Use the repo-local noreply email (`git config user.email`), commit bodies for non-trivial changes carry `[ai]` + the lifecycle report.
- No secrets or PII in tracked files. `.env` is gitignored.

## Pointers

- API contract: `API.md`
- Decisions: `docs/decision-log.md`
- Threat model: `docs/threat-models/browser-qa-mcp.md`
- Deploy: `docs/DEPLOYMENT.md`
