# Decision log

## D19 — agent usage contract (three layers) (2026-12-28)

**Problem:** an agent only calls browser-qa-mcp if it knows *when* to — a connected MCP server is inert unless the model is told to verify rendered pages before saying "done".

**Layer 1 — MCP `INSTRUCTIONS` + tool descriptions (universal).** The server `instructions`, the `help` text (`## When to use`) and each tool description carry the trigger phrases ("Use for UI changes", "Start here", "Use after inspect_page", "rendered check not possible"). Every MCP client sees these on connect, with no install step. Rejected: relying on `help` alone (the agent must call it first).

**Layer 2 — `AGENT-USAGE.md` + INSTALL prompt (install-time always-on).** A repo-root block wrapped in `agent-infra:browser-qa-mcp:start`/`end` markers is copied into the host's global instructions (OpenCode `instructions` array, or `AGENTS.md`/`CLAUDE.md`), so the rule is present before the first tool call. Delimiters make re-install and offboarding idempotent. Rejected: editing the user's global config from the server (no write access, host-specific).

**Layer 3 — no cross-service coupling.** browser-qa-mcp does not know about claimd/atlas/keyward/signalhub/blackbox; the suite-level combined contract lives in the `agent-infra` repo. Each service owns its own block.

**Invariant:** the three surfaces (instructions, tool descriptions/help, `AGENT-USAGE.md`) must keep the same when-to-use triggers; a test asserts the key phrases.

## D1 — Node 22 + TypeScript + Playwright + official MCP SDK (2026-12-26)

**Decision:** Node 22/TypeScript, Playwright (Chromium headless shell), `@modelcontextprotocol/sdk` Streamable HTTP transport, Express 5, zod 4.

**Why:** Playwright is the strongest headless-browser API for the required surfaces (console/network events, screenshots, `ariaSnapshot`, interaction flows, `page.evaluate`). The official MCP SDK ships Streamable HTTP server + `McpServer.registerTool` with zod schemas, so MCP is a thin layer. One runtime for server and browser automation; matches the existing MCP servers in this portfolio (TypeScript + SDK + Express). Python/FastAPI would have given `/openapi.json` for free, but the SDK-native MCP + one-language stack is simpler here; OpenAPI is generated from the same zod schemas via `z.toJSONSchema` instead.

**Rejected:** Python/FastAPI + Playwright (two toolchains for tests and server, MCP SDK less mature for Python), Puppeteer (weaker a11y snapshots), browserless (the ~3–4 GB image we are replacing).

## D2 — Five tools; fold console/network into inspect_page (2026-12-26)

**Decision:** v1 exposes `inspect_page`, `screenshot`, `evaluate`, `a11y`, `run_flow`. Console messages, failed requests and the request list are returned by `inspect_page` instead of separate `console`/`network` tools.

**Why:** One call answers "does this page load cleanly?" without the agent coordinating three tools. Smaller surface = fewer wrong tool choices. `include_requests: true` gives the focused network view when needed. Limits: 50 console errors/warnings, 50 failed requests, 100 requests.

## D3 — Stateless, no database (2026-12-26)

**Decision:** No SQLite, no volume, no persistence. Each tool call gets a fresh browser context and discards it; each `/mcp` request gets a fresh McpServer/transport with no session IDs.

**Why:** v1 explicitly excludes cookies/login/session state; nothing needs storing. No backup/restore, no migrations, no data-at-rest exposure. Backups become a non-issue and the container is genuinely disposable.

## D4 — Egress proxy with DNS pinning as the enforcement point (2026-12-26)

**Decision:** Chromium is launched with `--proxy-server` pointing at an in-process forward proxy, `--proxy-bypass-list=<-loopback>` and `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1`. The proxy runs the full URL policy (scheme, credentials, hostname, DNS resolve, all-IP CIDR checks) on every HTTP request, CONNECT tunnel and WS upgrade, and connects to the validated IP. The tool handler also pre-checks the URL before opening a browser.

**Why:** A single pre-navigation check is bypassable by redirects, DNS rebinding (pre-check resolves one IP, browser resolves another) and subresources. With the proxy as the only egress path, every request is re-checked and pinned. `--host-resolver-rules` makes direct DNS fail so the browser cannot sidestep the proxy; `EXCLUDE 127.0.0.1` is needed so Chromium can reach the local proxy.

**Trade-off:** One extra in-process hop per request; WebSocket upgrade proxying is basic (plain `ws://` only). TLS is end-to-end (CONNECT tunnel) — the proxy sees SNI/host but not content.

## D5 — URL policy: public by default, allow-listed LAN, always-deny metadata (2026-12-26)

**Decision:** No private CIDR is allowed by default; private ranges are opened only via `ALLOWED_CIDRS` (e.g. your LAN CIDR). Public internet is allowed via fallthrough. Always-denied (non-overridable): link-local incl. `169.254.169.254`, `fd00:ec2::254`, `0.0.0.0/8`, multicast, reserved, unspecified, NAT64, 6to4. Default-private-denied (overridable via `ALLOWED_CIDRS`/`ALLOWED_HOSTS`): loopback, RFC1918, CGNAT, IPv6 ULA, documentation ranges. `DENIED_CIDRS` wins over `ALLOWED_CIDRS`. All resolved IPs must pass.

**Why:** Agents need to test LAN services (via `ALLOWED_CIDRS`) and public sites; metadata/link-local must never be reachable even by misconfiguration. Configurable via `ALLOWED_CIDRS` / `DENIED_CIDRS` / `ALLOWED_HOSTS`.

## D6 — `--no-sandbox`, accepted risk AR-1 (2026-12-26)

**Decision:** Chromium runs with `--no-sandbox --disable-setuid-sandbox` inside a non-root, `cap_drop: ALL`, `no-new-privileges`, `read_only` container on its own bridge.

**Why:** Chromium's SUID/namespace sandbox cannot initialise under `cap_drop ALL` + `no-new-privileges` + non-root without extra capabilities (`SYS_ADMIN`) or a custom seccomp profile, which would weaken container isolation more than they help. Container-level isolation plus the URL policy are the compensating controls. Documented in `docs/threat-models/browser-qa-mcp.md` (AR-1).

## D7 — Slim image: `node:22-bookworm-slim` + Chromium headless shell (2026-12-26)

**Decision:** Two-stage Dockerfile; runtime installs OS deps (`playwright install-deps chromium`) and only the headless shell (`playwright install --only-shell chromium`) into `/ms-playwright`.

**Why:** The server has limited disk space; the existing `browserless/chrome` image is ~3–4 GB. The headless shell is ~100 MB download and avoids the full Chromium + channel builds. Built on the Mac for `linux/amd64` and shipped as `docker save | gzip` because the host has no registry access.

## D8 — Read-only rootfs with `/tmp` tmpfs; `HOME=/tmp` (2026-12-26)

**Decision:** Container `read_only: true`, tmpfs at `/tmp` (`noexec,nosuid,nodev,size=256m`), `HOME=/tmp`, `XDG_*_HOME=/tmp/...`, `--disable-dev-shm-usage` so Chromium's profile, cache and shm files stay in `/tmp`.

**Why:** Hardening requirement; Chromium needs a writable profile/cache/tmp directory, `/tmp` is the only writable path and holds no state across restarts.

## D9 — LAN bind via compose, fixed container port 8788 (2026-12-26) — *superseded by D18: port 8794, container `agent-infra-browser-qa-mcp`*

**Decision:** `ports: ["192.0.2.10:${PORT:-8788}:8788"]`, `environment: PORT: "8788"` (overrides `.env` so the container port cannot drift), own bridge `browser-qa-net` (not `proxy-net`), no nginx-proxy-manager.

**Why:** LAN-only, never `0.0.0.0`, no shared network with other stacks, not internet-facing. Binding the container to `0.0.0.0` internally is required for the docker port mapping to reach it; the host-side publish is the LAN constraint.

## D10 — Auth: fail-closed token, only `/healthz` open (2026-12-26)

**Decision:** `MCP_TOKEN` or `MCP_TOKEN_FILE` (≥16 chars) required at startup or the process exits. Constant-time digest compare of the bearer token. Every path except `GET /healthz` (including `/openapi.json`) requires the bearer token.

**Why:** Requirement: `/healthz` is the only unauthenticated path. Fail-closed avoids an accidentally open browser-execution service.

## D11 — Concurrency 1 by default (2026-12-26)

**Decision:** `MAX_CONCURRENCY=1` (allowed 1–2), queue with timeout (`QUEUE_TIMEOUT_MS`, default 30 s), `mem_limit 1g`, `pids_limit 256`. Tests default to 1 as well.

**Why:** The server is a small shared host with limited RAM already used by other containers. One Chromium context at a time keeps memory predictable; agents that fire parallel calls queue briefly instead of failing. Raise to 2 only if observed need.

## D12 — JSON responses for Streamable HTTP; no SSE, no sessions (2026-12-26)

**Decision:** `StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true })` per request; `GET`/`DELETE /mcp` → 405.

**Why:** Stateless server, no server-initiated messages; JSON responses are simpler for curl/agents and work with standard MCP clients. No session lifecycle to leak.

## D13 — No axe-core in v1 (2026-12-26)

**Decision:** `a11y` returns Playwright's `ariaSnapshot` only. axe-core deferred.

**Why:** The ARIA snapshot already gives structure/roles/names to an agent and Playwright ships it. axe-core is another dependency (MPL-2.0) and injects a large script; the "optionally if cheap" bar was not met for v1. Revisit if agents need concrete rule violations.

## D14 — Structured JSON logs to stdout; no secrets (2026-12-26)

**Decision:** One JSON object per line: `request` (method, path, status, duration_ms), `tool_call` (tool, ok, duration_ms, truncated error), `egress_blocked` (host, code, reason), lifecycle events. Never tokens, Authorization headers or query strings.

**Why:** `docker logs` friendly, greppable, auditable; no secret/PII leakage (rule 13).

## D15 — Post-review hardening (2026-12-26)

Security + code review of the first build produced these changes:

- **Loopback cannot be opened by `ALLOWED_HOSTS` alone** — loopback requires an explicit `ALLOWED_CIDRS` entry. `DENIED_CIDRS` still wins over both.
- **IPv4-compatible / IPv4-translated IPv6** (`::/96`, `::ffff:0:0:0/96`) added to `ALWAYS_DENIED_CIDRS`; `192.88.99.0/24` added to the default-private-deny list.
- **Egress proxy hardening** — `CONNECT`/upgrade upstream sockets get the 20 s idle timeout; a `CONNECT` error after the tunnel is established destroys the socket instead of writing a 502 into the tunnel; malformed CONNECT authorities are rejected; hop-by-hop headers are stripped from forwarded HTTP requests; WebSocket upgrades rewrite `Host` to the validated target; `parseAuthority` rejects unbracketed hosts containing `:`.
- **Browser-side request guard** aborts non-`http(s)`/`data:`/`blob:`/`about:` schemes (e.g. `file:`) instead of continuing them.
- **Auth gate runs before JSON body parsing** — unauthenticated requests get 401 before any body is parsed; covered by a test.
- **One overall timeout budget per call** — post-navigation waits and screenshots use the remaining budget rather than a second full timeout.
- **Evaluate result caps count UTF-8 bytes** (not UTF-16 code units); `run_flow` evaluate steps share the same serialisation check and now report a `code` on the failing step and summary.
- **Tool-call error logs strip URLs** (query strings never reach the logs). Browser manager closes a browser that finished launching after `close()`.
- **Compose**: `init: true` (reap Chromium children) and an explicit network name for the bridge network (now `agent-infra-browser-qa-mcp-net`, see D18).
- **Tests**: +11 (62 total) covering loopback-through-proxy blocking, blocked subresources, console cap, evaluate caps, redirect guard firing before Chromium's own limit, proxy isolation (GET/CONNECT/response cap), auth-before-body-parse, object viewport, schema rejection of 13 steps, `ALLOWED_HOSTS`/loopback and IPv6 edge cases.

## D16 — No `WWW-Authenticate` challenge on 401 (2026-12-26)

**Decision:** 401 responses carry only the JSON-RPC error body (`-32001 Unauthorized`); they do **not** include a `WWW-Authenticate: Bearer …` header.

**Why:** The MCP auth spec treats a 401 with a Bearer challenge as "OAuth required" and clients start OAuth discovery (`.well-known/oauth-protected-resource`, dynamic registration) instead of sending the static `Authorization` header from their config. Observed live with NanoClaw's agent container (opencode-ai 1.4.17): `browser-qa-mcp` failed with "mcp server requires authentication" while another remote MCP server whose 401 has no challenge header connected fine with the same header config. Removing the challenge header made static bearer tokens work. Auth is still fail-closed; only the challenge hint is omitted. A regression test asserts the header is absent.

## D17 — defaults and docs generalized for public consumption (2026-12-27)

**Decision:** default `ALLOWED_CIDRS` is now empty — private ranges are denied unless configured; docs/site/history use RFC 5737 `192.0.2.10` / `192.0.2.0/24` only as examples.

**Why:** the published docs and history carried a specific LAN address and internal identifiers; a neutral, deny-by-default URL policy is the right public default.

## D18 — full suite integration: names, variables, port 8794, onboarding/offboarding (2026-12-27)

**Decision:** browser-qa-mcp is integrated like the five Rust services wherever technically feasible:
- Repo `niels-emmer/agent-infra-browser-qa-mcp` (GitHub redirects the old URL); local folder `~/repositories/agent-infra-browser-qa-mcp`.
- Container `agent-infra-browser-qa-mcp`, image `agent-infra-browser-qa-mcp:latest`, network `agent-infra-browser-qa-mcp-net`, deploy dir `/home/deploy/docker/agent-infra-browser-qa-mcp`; compose shape aligned (no `build:` stanza, `BIND_HOST: 0.0.0.0`, `${LAN_IP:?set LAN_IP in .env}:${PORT:-8794}:8794`); Playwright-specific limits stay (`init: true`, mem 1g, pids 256, tmpfs /tmp 256m, node fetch healthcheck).
- Port 8788 → **8794** so the suite occupies one contiguous block (8789–8793 + 8794).
- Client token env `BROWSER_QA_MCP_TOKEN` in `~/.config/opencode/agent-infra.env` (same file as the other services; `browserqa.env` retired); opencode key stays `browser-qa-mcp`.
- HTTP/MCP contract gaps closed: `GET /` service info JSON, `help` tool (6 tools), non-empty `initialize.instructions`, 401 body `{"error":"unauthorized","message":"a valid Authorization: Bearer token is required"}` (still no `WWW-Authenticate`).
- Onboarding/offboarding: `INSTALL.md` prompt now matches the suite (repo URLs, `$BROWSER_QA_MCP_TOKEN` in agent-infra.env, verify with `help`), plus an **Offboarding** section; suite CONVENTIONS gains the same offboarding checklist.
- Keyward fronts it as backend `browser-qa-mcp` (`/run/secrets/browser-qa-mcp_token`); NanoClaw uses the generic stdio bridge `agent-infra-mcp-stdio.mjs` with `AGENT_INFRA_MCP_*` env and `browser-qa-mcp.token`; atlas gets a manual MCP entry with the repo URL.
- Version stays 0.1.0; first tag `v0.1.0` + GitHub release.

**Unchanged:** project/MCP/opencode name `browser-qa-mcp`; TypeScript/Node + Playwright stack (no Rust kit); stateless design; URL/SSRF policy.
