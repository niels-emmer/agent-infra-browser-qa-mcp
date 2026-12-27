# Threat model — browser-qa-mcp

**Scope:** the whole service — HTTP/MCP ingress, browser execution, egress proxy, container — in its v1 deployment on the server LAN (`http://192.0.2.10:8794`). The suite-integration additions (`GET /` service info, `help` tool, `initialize.instructions`, suite-shape 401 body) expose no new data or capability; `/` and `help` are bearer-gated like every other path.
**Method:** STRIDE at each trust boundary; accepted risks recorded in the register at the end.
**Date:** 2026-12-26.

## What is being protected

| Asset | Why it matters |
| --- | --- |
| Host network (allowed LAN ranges, host loopback, cloud metadata) | SSRF target; the browser executes attacker-influenced content |
| Bearer token (`MCP_TOKEN`) | Grants browser execution + LAN reachability |
| Container / host integrity | Shared server runs other services |
| Agent-supplied URL/JS data | Untrusted input from the agent (and from pages it visits) |
| Availability of the server | Small shared server with limited RAM and disk |

No user accounts, no PII, no database, no persistent browser state.

## Data flow

```
Agent (OpenCode / NanoClaw)  ──HTTP (LAN, Bearer)──▶  Express server (:8794)
                                                          │
                                                          ├─▶ /healthz (open, {status,version,uptime})
                                                          ├─▶ /openapi.json (Bearer)
                                                          └─▶ /mcp → CaptureService → Chromium (headless shell)
                                                                                          │  HTTP/CONNECT/WS
                                                                                          ▼
                                                                                egress proxy (127.0.0.1:ephemeral)
                                                                                          │  policy check + DNS + IP pin
                                                                                          ▼
                                                                              public internet / allowed LAN (ALLOWED_CIDRS)
```

## Trust boundaries

- **TB1 agent → server**: LAN HTTP, bearer token, JSON body (1 MB cap), zod-validated tool args.
- **TB2 server → browser**: CDP over pipe; browser runs untrusted page content; tool args (URL, selectors, JS expression) cross into the page world.
- **TB3 browser → egress proxy → network**: every request is re-validated (scheme, host, DNS, all IPs) and pinned to the validated IP.
- **TB4 container → host**: non-root, `read_only`, `cap_drop ALL`, `no-new-privileges`, own bridge, LAN-IP-only port publish.
- **TB5 host → agent (responses/logs)**: JSON results, console messages/failed URLs from visited pages, screenshots; logs to stdout.

## Threats and controls

| # | STRIDE | Threat | Control | Status |
| --- | --- | --- | --- | --- |
| 1 | S | Unauthenticated caller reaches `/mcp` and drives the browser | Bearer token on every path except `GET /healthz`; constant-time digest compare; fail-closed startup without token ≥16 chars; 401 on missing/wrong/non-Bearer | Mitigated |
| 2 | S | Caller spoofs the agent via token guessing | 64-hex random token (`openssl rand -hex 32`); no rate-limit disclosure differences; token never logged | Mitigated (no per-agent identity — AR-4) |
| 3 | T | Redirect / DNS rebinding bypasses the SSRF allow-list | Every browser request goes through the egress proxy; policy re-evaluated per request incl. DNS; all resolved IPs must pass; connection pinned to validated IP; browser cannot resolve DNS directly (`--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1` — the exclusion only lets Chromium reach the local proxy) and loopback is not in the implicit proxy bypass (`--proxy-bypass-list=<-loopback>`) | Mitigated (tested: redirect→metadata blocked; page requests to `[::1]` reach the proxy and get a 403; direct proxy GET/CONNECT refused) |
| 4 | T | `file:`, `data:`, `javascript:`, `chrome:`, `about:`, `view-source:`, credentials in URL | Scheme allow-list (`http:`/`https:` only) + credential rejection at pre-check and proxy; browser refuses `http→file` redirects (tested) | Mitigated |
| 5 | T | Access to cloud metadata / link-local / loopback / other private ranges | Always-denied ranges (169.254.0.0/16, fd00:ec2::254, fe80::/10, 0.0.0.0/8, multicast, reserved, NAT64, 6to4, `::/96` IPv4-compatible, `::ffff:0:0:0/96` IPv4-translated); default-private-deny (loopback, RFC1918, CGNAT, ULA, doc ranges); `DENIED_CIDRS` wins over `ALLOWED_CIDRS` and `ALLOWED_HOSTS`; `ALLOWED_HOSTS` opens private hosts but never loopback or always-denied ranges; IPv4-mapped IPv6 normalised to IPv4; any denied address rejects the URL | Mitigated (unit-tested) |
| 6 | T | Header injection / cookie reuse across callers | The service accepts no caller-supplied request headers, no cookies and no credentials; no header-injection feature; fresh BrowserContext per call, no persistence; the proxy pins `Host` to the validated target and strips hop-by-hop headers. Page-originated headers (set by the page's own fetch/DOM) are forwarded as in any browser (AR-10) | Mitigated |
| 7 | I | Token or Authorization header leaks into logs/docs/commits | Request logs log method/path/status/duration only; no headers or query strings; tool-call error logs strip URLs; token only in host `.env` (600) and the operator's `~/.config/opencode/agent-infra.env` (`BROWSER_QA_MCP_TOKEN`, 600), passed to the container via `env_file` (visible to docker-group users on the single-operator host — AR-9); `.env` gitignored/dockerignored/rsync-excluded | Mitigated |
| 8 | I | Cross-call data leak (cookies, localStorage, cache) | New context per call, closed in `finally`; `serviceWorkers: "block"`; no downloads; nothing on disk | Mitigated |
| 9 | I | Screenshot / evaluate result leaks host files | Browser has no filesystem access beyond its own sandboxed profile; `file:` blocked; no Node integration in page | Mitigated (AR-2) |
| 10 | I | SSRF via the egress proxy as an open proxy | Proxy binds `127.0.0.1` only inside the container; every request policy-checked; browser is the only client; container has no other processes | Mitigated |
| 11 | D | One caller exhausts memory/CPU (huge responses, many requests, long flows, many screenshots) | `MAX_CONCURRENCY` 1 (max 2) + queue timeout; per-call timeout default 30 s / max 60 s + context watchdog; `MAX_REDIRECTS` 5; proxy response cap 10 MB; caps on console/failed/requests/evaluate/screenshot/snapshot; max 12 flow steps; container `mem_limit 1g`, `pids_limit 256`, `cpus 1.0` | Mitigated |
| 12 | D | Infinite redirects / slow targets hold the browser | HTTP 3xx redirect guard aborts after `MAX_REDIRECTS` (5) hops; navigation timeouts + a single overall per-call budget; proxy upstream timeout 20 s on HTTP, CONNECT and WS; watchdog closes the context. Meta-refresh / JS redirect loops are bounded by the call timeout (not the redirect cap) | Mitigated |
| 13 | D | Crash loop / browser leak | Browser relaunch on `disconnected`; context closed in `finally`; `restart: unless-stopped`; healthcheck never launches the browser | Mitigated |
| 14 | R | No audit of who called what | Structured JSON logs (`request`, `tool_call`, `egress_blocked`) with timestamps to container stdout; no per-agent identity in v1 | Partial (AR-4) |
| 15 | E | Container escape / privilege escalation from the browser | Non-root uid 10001; `cap_drop: ALL`; `no-new-privileges`; `read_only` rootfs; `/tmp` tmpfs `noexec,nosuid,nodev`; no host mounts; own bridge; no docker socket | Mitigated (AR-1: `--no-sandbox`) |
| 16 | E | Pivot from the browser/container to other LAN services | Destination reachable only via policy-checked proxy; allowed LAN `/24` is the same access the agents already have; other private ranges denied; metadata always denied; container has no credentials | Accepted/limited (AR-5) |
| 17 | T | Browser auto-update / background traffic exfiltrates | `--disable-background-networking`, `--disable-component-update`, `--disable-sync`, `--no-first-run`, `--disable-domain-reliability`, `--metrics-recording-only`; all traffic still goes through the proxy | Mitigated |
| 18 | T | Request body flooding / oversized JSON | `express.json({ limit: "1mb" })` → 413 JSON-RPC error; 1 MB cap before parse | Mitigated |
| 19 | S | WebSocket upgrades bypass proxy policy | `upgrade` handler validates the target, pins the IP and rewrites `Host` to the validated target (plain `ws://`); `wss://` arrives via CONNECT which is validated; upstream sockets carry a 20 s idle timeout | Mitigated |
| 20 | I | Page content (console messages, URLs) injected into agent context as instructions | Out of scope for this service; agents treat tool output as untrusted data. Console/URLs are truncated (2 KB/message, caps) | Documented |

## Accepted risks

| ID | Risk | Rationale | Owner |
| --- | --- | --- | --- |
| **AR-1** | **`--no-sandbox` for Chromium** — renderer processes are not OS-sandboxed inside the container. A renderer exploit could compromise the browser process / container user. | Chromium's SUID and namespace sandbox cannot operate under the required hardening (`cap_drop: ALL`, `no-new-privileges`, non-root, no `SYS_ADMIN`, no custom seccomp). Adding `SYS_ADMIN` + unconfined seccomp would give the container *more* host-level power than `--no-sandbox` costs. Compensating controls: dedicated non-root user, `read_only` rootfs, `cap_drop ALL`, `no-new-privileges`, no host mounts/volumes/credentials, own bridge, 1 GB memory cap, own container, LAN-IP-only publish, URL policy on every request. Residual: a Chromium 0-day capable of escaping the renderer could act as uid 10001 in this container and reach allowed destinations via the policy-checked proxy. | Service owner |
| **AR-2** | **`evaluate` runs arbitrary caller-supplied JavaScript in the page.** This is a feature. It runs only in the Chromium page world with no Node/filesystem access; output capped at 64 KB; cannot open URLs outside the proxy policy. | Core requirement (agents need to assert DOM state). Browser has no host access. | Service owner |
| **AR-3** | **Bearer token over plain HTTP on the LAN** (no TLS). A LAN sniffer could capture the token. | Service is LAN-only by requirement, not routed via nginx-proxy-manager, not internet-facing. Token grants browser QA only (reads public/LAN pages, renders them) — no writes, no credentials. TLS would need a certificate + proxy host, which conflicts with "not exposed via nginx-proxy-manager". | Service owner |
| **AR-4** | **One shared bearer token, no per-agent identity or per-caller rate limits.** Any holder can call every tool; logs cannot attribute calls to a specific agent. | v1 scope; single-operator LAN. Rotation is a two-file edit + restart. | Service owner |
| **AR-5** | **Egress proxy allows any port on allowed destinations** (public internet + `ALLOWED_CIDRS`). A caller can make the service connect to any port on a LAN host it is allowed to reach. | Agents already have direct LAN access; the allow-list is exactly the intended QA target range. Metadata/link-local/other private ranges are blocked. Restricting ports would break LAN services on non-standard ports (e.g. 3000, 3456, 8794). | Service owner |
| **AR-6** | **Unpatched Chromium / npm dependency CVEs.** | Image is rebuilt from pinned versions; Dependabot watches npm/actions/docker; the host has no registry access, so updates are shipped from the Mac. No automated CVE scanning in the deploy loop. | Service owner |
| **AR-7** | **`GET /healthz` is unauthenticated** and discloses `version` and `uptime_s`. | Required by the container healthcheck and monitoring; no sensitive data. | Service owner |
| **AR-8** | **Page-supplied content in tool output** (console text, URLs, ARIA snapshot, evaluate results) could contain prompt-injection text. | The service truncates/caps and labels it as data; instruction-vs-data separation is the calling agent's responsibility. | Calling agents |
| **AR-9** | **Token is present in the container environment** (`env_file: .env`), so it is visible via `docker inspect` to users in the docker group on the single-operator host. | Avoids a host bind mount (explicitly disallowed) and keeps the value only in the host `.env` (600). `MCP_TOKEN_FILE` is supported as an alternative for hosts that prefer a secret file. | Service owner |
| **AR-10** | **The browser forwards page-originated request headers** (e.g. same-origin cookies set by the page itself, an `Authorization` header set by the page's own `fetch`) to the target origin. | Standard browser semantics; the service never adds its own token/cookies/headers to browser traffic, and each call starts from an empty context. | Service owner |
| **AR-11** | **A client disconnect does not cancel an in-flight tool call**; the browser work runs to completion (bounded by the call timeout) and holds the concurrency slot. | Bounded by `MAX_TIMEOUT_MS` and the context watchdog; acceptable at concurrency 1–2. | Service owner |

## Open questions

- Should a second token be issued per agent (OpenCode vs NanoClaw) for attribution/revocation granularity? (AR-4)
- Is axe-core worth the dependency for concrete a11y violations, or is the ARIA snapshot enough? (D13)
- Should `MAX_CONCURRENCY=2` be enabled once memory headroom on the server is confirmed?
