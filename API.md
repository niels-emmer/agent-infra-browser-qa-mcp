# browser-qa-mcp — Agent API

Machine-readable spec: `GET /openapi.json` (bearer token required; includes `x-mcp-tools` with JSON Schemas for every tool).

All example addresses use `192.0.2.10` (RFC 5737) — substitute your server's LAN IP.

- **Base URL (LAN):** `http://192.0.2.10:8794`
- **MCP endpoint:** `POST http://192.0.2.10:8794/mcp` (MCP Streamable HTTP, stateless, JSON-RPC 2.0, JSON responses)
- **Auth:** `Authorization: Bearer $BROWSER_QA_MCP_TOKEN` on every path except `GET /healthz` (suite token file: `~/.config/opencode/agent-infra.env`)
- **Service info:** `GET /` → `{"service":"browser-qa-mcp","version":"0.1.0","description":"…","docs":"…","mcp":"/mcp","openapi":"/openapi.json","health":"/healthz"}` (bearer)
- **Liveness:** `GET /healthz` → `{"status":"ok","version":"0.1.0","uptime_s":123}` (no auth)
- **Health client config:** see [Connect](#connect) below

## Connect

OpenCode (`opencode.json`, under `mcp.servers`):

```json
{
  "mcp": {
    "servers": {
      "browser-qa-mcp": {
        "type": "remote",
        "url": "http://192.0.2.10:8794/mcp",
        "headers": { "Authorization": "Bearer {env:BROWSER_QA_MCP_TOKEN}" },
        "disabled": false
      }
    }
  }
}
```

The token file is `~/.config/opencode/agent-infra.env` (`BROWSER_QA_MCP_TOKEN=...`, mode 600, sourced from `~/.zshenv` — the same file as the other agent-infra services).

Generic MCP Streamable HTTP client: URL `http://192.0.2.10:8794/mcp`, header `Authorization: Bearer <token>`, protocol version `2025-06-18`, transport `streamable-http`, no session handling needed.

### Raw JSON-RPC examples

The MCP Streamable HTTP transport requires clients to accept both JSON and SSE
(`Accept: application/json, text/event-stream`); a request without that header
is answered `406 Not Acceptable`.

```sh
TOKEN="$BROWSER_QA_MCP_TOKEN"
BASE="http://192.0.2.10:8794"
ACCEPT='Accept: application/json, text/event-stream'

# initialize
curl -fsS "$BASE/mcp" -H "Authorization: Bearer $TOKEN" -H "$ACCEPT" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"agent","version":"1.0"}}}'

# tools/list
curl -fsS "$BASE/mcp" -H "Authorization: Bearer $TOKEN" -H "$ACCEPT" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'

# tools/call
curl -fsS "$BASE/mcp" -H "Authorization: Bearer $TOKEN" -H "$ACCEPT" -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"inspect_page","arguments":{"url":"https://example.com/"}}}'
```

## Tools

When to call these (the usage contract): [AGENT-USAGE.md](AGENT-USAGE.md) — also mirrored in the MCP server `instructions` and each tool description.

Every tool takes a `url` (absolute `http://` or `https://`) and is **stateless per call**: a fresh browser context (no cookies, login or storage carried over) is created and discarded. Results are returned both as a text content block containing JSON (`content[0].text`, parse it) and as `structuredContent`.

Common optional arguments:

- `viewport`: `"1440x900"` (string) or `{"width":1440,"height":900}`. Default `1440x900`; range 100–4000.
- `timeout_ms`: overall timeout budget for the call. Default 30000, capped by `MAX_TIMEOUT_MS` (default 60000).
- `wait_for_selector`: CSS selector to wait for (visible) before collecting results (default timeout = budget).
- `wait_until`: `load` (default) | `domcontentloaded` | `networkidle` | `commit`.

### `help`

No args → `{"help":"…"}` — the onboarding and usage guide (tools, SSRF policy, HTTP surface). Call it first.

### `inspect_page`

Loads a URL and reports whether it loads cleanly.

| Arg | Type | Notes |
| --- | --- | --- |
| `url` | string | required |
| `viewport` | string \| object | optional |
| `wait_until` | string | optional |
| `wait_for_selector` | string | optional |
| `timeout_ms` | number | optional |
| `include_requests` | boolean | optional; adds the request list with statuses (capped at 100) |

Returns:

```json
{
  "status": 200,
  "title": "Example Domain",
  "final_url": "https://example.com/",
  "console": { "errors": [], "warnings": [], "truncated": false },
  "page_errors": [],
  "failed_requests": [
    { "type": "http_error", "url": "https://example.com/missing.js", "method": "GET", "resource_type": "script", "status": 404 },
    { "type": "request_failed", "url": "https://cdn.invalid/x.png", "method": "GET", "resource_type": "image", "error": "net::ERR_NAME_NOT_RESOLVED" }
  ],
  "failed_requests_truncated": false,
  "timing_ms": 812,
  "wait_for_selector": { "selector": "#app", "found": true }
}
```

With `include_requests: true` the result also contains `requests: [{url, method, resource_type, status}]` and `requests_truncated`. `console` errors/warnings and `failed_requests` are capped (50 each by default). This replaces separate `console`/`network` tools.

### `screenshot`

| Arg | Type | Notes |
| --- | --- | --- |
| `url` | string | required |
| `viewport` | string \| object | optional (default 1440x900) |
| `full_page` | boolean | optional (default false) |
| `selector` | string | optional; capture only that element |
| `color_scheme` | `"light"` \| `"dark"` | optional (default light) |
| `wait_for_selector` | string | optional |
| `timeout_ms` | number | optional |

Returns two content blocks: a text block with metadata and an **image block** (`mimeType: "image/png"`, base64 `data`). Metadata:

```json
{ "url": "https://example.com/", "final_url": "https://example.com/", "status": 200, "title": "Example Domain",
  "width": 1440, "height": 900, "bytes": 18342, "full_page": false, "selector": null, "color_scheme": "light",
  "viewport": { "width": 1440, "height": 900 }, "timing_ms": 640 }
```

### `evaluate`

| Arg | Type | Notes |
| --- | --- | --- |
| `url` | string | required |
| `expression` | string | required, 1–10000 chars; evaluated in the page |
| `viewport`, `wait_for_selector`, `timeout_ms` | | optional |

Returns `{url, final_url, status, title, result, is_undefined, bytes, timing_ms}`. The result must be JSON-serialisable and ≤ 64 KB; `undefined` becomes `result: null, is_undefined: true`.

Example: `{"url":"https://example.com/","expression":"document.querySelector('#services').dataset.ssr === undefined"}` → `result: false`.

### `a11y`

| Arg | Type | Notes |
| --- | --- | --- |
| `url` | string | required |
| `viewport`, `wait_until`, `wait_for_selector`, `timeout_ms` | | optional |

Returns `{url, final_url, title, format: "playwright-aria-snapshot", snapshot, chars, truncated, timing_ms}`. `snapshot` is Playwright's YAML-like ARIA tree of `<body>` (capped at 50000 chars). Non-empty for any page with content.

### `run_flow`

| Arg | Type | Notes |
| --- | --- | --- |
| `steps` | array | required, 1–12 steps |
| `viewport` | string \| object | optional |
| `timeout_ms` | number | optional overall budget (default 30000) |

Step objects (`action` discriminator):

| Action | Fields |
| --- | --- |
| `goto` | `url`, optional `wait_until`, `timeout_ms` |
| `click` | `selector`, optional `timeout_ms` |
| `fill` | `selector`, `value`, optional `timeout_ms` |
| `press` | `key` (e.g. `Enter`, `Control+A`), optional `selector`, `timeout_ms` |
| `wait_for` | `selector`, optional `state` (`visible` default, `attached`, `hidden`, `detached`), `timeout_ms` |
| `evaluate` | `expression`, optional `timeout_ms` |
| `screenshot` | optional `name`, `selector`, `full_page`, `timeout_ms` |

Steps run in order in one context and stop at the first failure. Result: one text block with the summary plus one image block per screenshot.

```json
{
  "ok": true,
  "error": null,
  "final_url": "https://example.com/app",
  "title": "App",
  "steps": [
    { "index": 1, "action": "goto", "ok": true, "duration_ms": 410, "status": 200, "final_url": "https://example.com/app" },
    { "index": 2, "action": "fill", "ok": true, "duration_ms": 12 },
    { "index": 3, "action": "click", "ok": true, "duration_ms": 25 },
    { "index": 4, "action": "wait_for", "ok": true, "duration_ms": 30, "selector": "#done", "state": "visible" },
    { "index": 5, "action": "evaluate", "ok": true, "duration_ms": 4, "result": "Hello Ada", "is_undefined": false },
    { "index": 6, "action": "screenshot", "ok": true, "duration_ms": 80, "name": "after-click", "width": 1440, "height": 900, "bytes": 20123, "selector": null, "full_page": false }
  ],
  "screenshots": [ { "name": "after-click", "width": 1440, "height": 900, "bytes": 20123 } ],
  "failed_requests": [],
  "console_errors": [],
  "timing_ms": 1620
}
```

A failed flow returns `isError: true` on the MCP result with the same JSON body (`ok: false`, failing step recorded with an `error` and a stable `code` when available, later steps not executed).

## Errors

Tool-level failures come back as an MCP tool result with `isError: true` and a text block containing:

```json
{ "error": "URL rejected (ip_denied): Address 169.254.169.254 (169.254.169.254) is blocked by policy.", "code": "ip_denied" }
```

Stable codes: `scheme_not_allowed`, `credentials_not_allowed`, `invalid_url`, `dns_resolution_failed`, `ip_denied`, `ip_private_denied`, `url_blocked` (redirected to a disallowed target), `navigation_failed`, `selector_timeout`, `screenshot_failed`, `evaluate_failed`, `a11y_failed`, `result_too_large`, `screenshot_too_large`, `server_busy`, `invalid_viewport`, `invalid_steps`.

HTTP errors: `401` for a missing/wrong token on any path except `/healthz`, with the suite body `{"error":"unauthorized","message":"a valid Authorization: Bearer token is required"}` — the 401 deliberately carries no `WWW-Authenticate` challenge, so MCP clients use their configured static bearer header instead of starting OAuth discovery; `406` when the MCP `Accept` header lacks `application/json` or `text/event-stream`; `405` on `GET`/`DELETE`/`PUT /mcp` (JSON-RPC error `-32000`); `400` (`-32700`) on malformed JSON; `413` on a body over 1 MB; `404` (`-32601`) on unknown paths (with a valid token). Tool errors come back as `isError: true` with `{"error":"…","code":"…"}`.

## URL policy

- Only `http://` and `https://`. No `file:`, `data:`, `javascript:`, `chrome:`, `about:`, `view-source:`, `ftp:`, `ws:`.
- Credentials in the URL (`https://user:pass@host/`) are rejected.
- Every resolved IP is checked. **Any** denied address rejects the whole URL.
- Default allow: public internet only (no private ranges); list your LAN in `ALLOWED_CIDRS` (e.g. `192.168.1.0/24`).
- Default deny (unless allow-listed): loopback, RFC1918, CGNAT, IPv6 ULA, documentation ranges. **Always** denied: link-local incl. `169.254.169.254`, `fd00:ec2::254`, unspecified, multicast, reserved, NAT64, 6to4, IPv4-compatible IPv6 (`::/96`), IPv4-translated IPv6.
- `ALLOWED_HOSTS` opens private hosts but not loopback (loopback needs `ALLOWED_CIDRS`); `DENIED_CIDRS` wins over both.
- Every browser request (including redirects) goes through the service's egress proxy, which re-validates the URL + DNS and pins the connection to the validated IP (DNS rebinding cannot bypass it).

## Limits

- Concurrency: `MAX_CONCURRENCY` contexts at once (default 1, max 2); extra calls queue up to `QUEUE_TIMEOUT_MS` (default 30 s) then return `server_busy`.
- Timeouts: `DEFAULT_TIMEOUT_MS` 30 s, `MAX_TIMEOUT_MS` 60 s.
- Redirects: at most 5 HTTP 3xx hops per chain (meta-refresh / JS navigation loops are bounded by the call timeout instead).
- Response size: 10 MB per proxied response.
- Output caps: console messages 50, failed requests 50, requests 100, evaluate result 64 KB, screenshot 10 MB, a11y snapshot 50000 chars, flow 12 steps.
- No cookies, credentials, custom request headers or browser state persist between calls. The service adds no headers of its own; the browser forwards page-originated headers as any browser would. Navigations triggered by `click`/`press`/`evaluate` are not pre-checked — the egress proxy enforces the URL policy on them.
