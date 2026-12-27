# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [Unreleased]

- Default `ALLOWED_CIDRS` is now empty (private ranges are denied unless configured); example addresses
  in docs use RFC 5737 `192.0.2.10`. Docs generalized for public consumption.
- `docker-compose.yml` binds `${LAN_IP}` from `.env`; set `LAN_IP` to your host's LAN address.
- Added `INSTALL.md` ("ask your agent to install it" prompt) and a suite note in `README.md`/`AGENTS.md`;
  browser-qa-mcp is the sixth member of the [agent-infra](https://github.com/niels-emmer/agent-infra) suite.

## [0.1.0] — 2026-12-26

Initial release.

### Added

- MCP server over Streamable HTTP at `POST /mcp` (stateless, JSON responses) with five tools: `inspect_page`, `screenshot`, `evaluate`, `a11y`, `run_flow`.
- `GET /healthz` (open liveness probe), `GET /openapi.json` (OpenAPI 3.1 with `x-mcp-tools` schemas), `API.md`.
- Fail-closed bearer auth (`MCP_TOKEN` / `MCP_TOKEN_FILE`); `/healthz` is the only unauthenticated path.
- URL/SSRF policy: http/https only, no credentials, all-IP CIDR checks, always-denied metadata/link-local ranges, configurable `ALLOWED_CIDRS` / `DENIED_CIDRS` / `ALLOWED_HOSTS`.
- Egress proxy with DNS re-resolution and IP pinning on every browser request (redirects, subresources, CONNECT, WS) plus browser-side DNS blocking.
- Per-call timeouts, redirect cap, response/console/request/result/screenshot caps, concurrency semaphore, context watchdog.
- Structured JSON logs to stdout (requests, tool calls, blocked egress; no tokens/headers/query strings).
- Hardened Docker image (non-root, read-only rootfs + `/tmp` tmpfs, `cap_drop ALL`, `no-new-privileges`, healthcheck, memory/pid/CPU limits) and compose binding only the host LAN IP on its own bridge network.
- Test suite (62 tests): URL policy, auth, limits, egress proxy isolation, all tools against local fixtures with real Chromium, MCP initialize/tools/list/tools/call over HTTP.
- Docs: README, API.md, AGENTS.md, ARCHITECTURE, DEVELOPMENT, DEPLOYMENT, decision log, STRIDE threat model, SECURITY, CONTRIBUTING, THIRD_PARTY.
- GitHub Actions CI (lint, typecheck, build, tests, npm audit) and Dependabot.
