# Security policy

browser-qa-mcp is a LAN-only, bearer-token protected browser-execution service. It is **not** intended to be exposed to the internet.

## Reporting a vulnerability

Please report security issues privately via GitHub's "Report a vulnerability" (Security → Advisories) on `niels-emmer/agent-infra-browser-qa-mcp`, or by opening a minimal issue that does not include exploit details. Do not include tokens or live URLs in reports.

## Security model (summary)

- `GET /healthz` is the only unauthenticated path; everything else requires `Authorization: Bearer <token>` (fail-closed at startup).
- URL policy: `http:`/`https:` only, no credentials, every resolved IP checked; link-local/metadata always denied; loopback/RFC1918/etc. denied unless allow-listed (`ALLOWED_CIDRS`; empty by default — private ranges are denied unless listed).
- Every browser request (including redirects) passes through an in-process egress proxy that re-validates the URL + DNS and pins the connection to the validated IP.
- Container hardening: non-root, `read_only` rootfs, `cap_drop: ALL`, `no-new-privileges`, own bridge network, LAN-IP-only port publish, memory/pid caps.
- `--no-sandbox` is an accepted risk (AR-1) — see `docs/threat-models/browser-qa-mcp.md`.
- No cookies, credentials, custom headers or persistent browser state; no database.

The full STRIDE threat model and accepted-risk register live in [docs/threat-models/browser-qa-mcp.md](docs/threat-models/browser-qa-mcp.md).

## Secrets

Never commit `.env`, tokens or credentials. The bearer token is generated with `openssl rand -hex 32` and kept only in the host `.env` (mode 600) and the operator's `~/.config/opencode/agent-infra.env` (mode 600, `BROWSER_QA_MCP_TOKEN`).
