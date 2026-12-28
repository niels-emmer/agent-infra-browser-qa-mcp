# Changelog

All notable changes to this project are documented here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow [SemVer](https://semver.org/).

## [Unreleased]

- Agent usage contract: MCP server `instructions`, `help` (`## When to use`) and tool descriptions
  now state when to use browser-qa-mcp (UI changes, rendered-page checks, deploy verification,
  client-side bugs — not backend/CLI work; `inspect_page` first, then `a11y`/`screenshot`/`evaluate`/`run_flow`;
  say "rendered check: not possible" when unavailable); new `AGENT-USAGE.md` (delimited block) for
  always-on global instructions; `INSTALL.md` prompt and manual steps install it, offboarding removes it.

## [0.1.0] — 2026-12-27

Initial release.

### Added

- MCP server over Streamable HTTP at `POST /mcp` (stateless, JSON responses) with six tools: `help`, `inspect_page`, `screenshot`, `evaluate`, `a11y`, `run_flow`, plus `initialize.instructions`.
- `GET /healthz` (open liveness probe), `GET /openapi.json` (OpenAPI 3.1 with `x-mcp-tools` schemas), `GET /` (service info JSON, bearer), `API.md`, `INSTALL.md` (suite onboarding prompt + offboarding checklist).
- URL/SSRF policy enforced twice (tool pre-check + egress proxy on every request with DNS pinning); stateless per-call browser contexts; concurrency semaphore; structured JSON logs without secrets.
- Hardened container (`node:22-bookworm-slim`, Chromium headless shell, uid 10001, read_only, cap_drop ALL, no-new-privileges, own bridge network, LAN-IP-only bind via `LAN_IP` from `.env`).

### Changed — suite integration (2026-12-27)

- Full member of the [agent-infra](https://github.com/niels-emmer/agent-infra) suite: repo `niels-emmer/agent-infra-browser-qa-mcp`, container `agent-infra-browser-qa-mcp`, image `agent-infra-browser-qa-mcp:latest`, network `agent-infra-browser-qa-mcp-net`, deploy dir `/home/deploy/docker/agent-infra-browser-qa-mcp`.
- Port 8788 → 8794; compose uses `${LAN_IP}` from `.env` (fail-fast) and no longer carries a `build:` stanza.
- Client token env `BROWSER_QA_MCP_TOKEN` in `~/.config/opencode/agent-infra.env` (replaces `BROWSERQA_MCP_TOKEN` in `browserqa.env`).
- 401 responses now use the suite body `{"error":"unauthorized","message":"a valid Authorization: Bearer token is required"}` (no `WWW-Authenticate`).
- Suite onboarding prompt in `INSTALL.md` (verifies with `help`), offboarding checklist; keyward backend `browser-qa-mcp`; NanoClaw generic stdio bridge.
