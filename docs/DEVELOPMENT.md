# Development

## Prerequisites

- Node 22+ (macOS dev machine: Homebrew node at `/opt/homebrew/bin/node`)
- Playwright Chromium headless shell for the tests: `npx playwright install --only-shell chromium`

## Setup

```sh
npm ci
cp .env.example .env
# edit .env: set MCP_TOKEN=$(openssl rand -hex 32)
set -a; . ./.env; set +a
```

## Run

```sh
npm run dev        # tsx watch src/index.ts — listens on :8794
npm run build && npm start   # compiled output
```

Verify:

```sh
curl -fsS http://127.0.0.1:8794/healthz
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://127.0.0.1:8794/mcp   # 401 without token
curl -fsS http://127.0.0.1:8794/openapi.json -H "Authorization: Bearer $MCP_TOKEN" | head -c 400
curl -fsS http://127.0.0.1:8794/ -H "Authorization: Bearer $MCP_TOKEN"
```

Run the local fixture pages (`test/fixture-server.ts`) in one terminal and point tools at it:

```sh
npm run fixture     # prints e.g. http://127.0.0.1:41234
```

## Quality gates

```sh
npm run lint
npm run typecheck
npm test
```

- `npm test` runs `tsx --test test/*.test.ts`. Files run in parallel, each browser-using file launches its own Chromium instance against a local fixture server.
- Unit tests (`test/url-policy.test.ts`, `test/auth.test.ts`, `test/limits.test.ts`) need no browser and no network.
- `test/tools.test.ts` runs every tool against the fixture with real Chromium.
- `test/mcp.test.ts` starts the HTTP server and exercises initialize → tools/list → tools/call over Streamable HTTP.

### Test fixture

`test/fixture-server.ts` routes:

| Route | Purpose |
| --- | --- |
| `/` | clean page, title `Browser QA Fixture`, nav/main/h1/button/input |
| `/flow` | input + button; click (or Enter) sets `#out` to `Hello <name>` and appends `#done` |
| `/noisy` | console.error + console.warn + fetch to `/missing` (404) + image to closed port (502) |
| `/tall` | 3000px page for `full_page` and selector screenshots |
| `/redirect-metadata` | 302 → `http://169.254.169.254/latest/meta-data/` (blocked by the proxy) |
| `/redirect-file` | 302 → `file:///etc/passwd` |
| `/redirect-ok` | 302 → `/` |
| `/redirect-loop` | 302 to itself (hits the redirect cap) |
| `/api/data` | JSON |
| anything else | 404 |

## Adding or changing a tool

1. Zod schema + description in `src/mcp.ts` (`TOOL_SHAPES`, `TOOL_DESCRIPTIONS`) — descriptions are what the calling model reads. (`help` lives in `TOOL_SHAPES` with an empty object schema.)
2. Implementation in `src/capture.ts` (use `withContext`, `precheck`, `installRequestGuards`, `okResult`/`errorResult`).
3. `/openapi.json` picks the tool up automatically via `toolDocs()`.
4. Tests in `test/tools.test.ts` + `test/mcp.test.ts`.
5. Update `README.md` and `API.md` in the same change.

## Code conventions

- TypeScript strict (`noUncheckedIndexedAccess`). ESM (`"type": "module"`, `.js` import suffixes for NodeNext).
- Errors thrown as `ToolError(message, code)` inside capture; `guarded()` in `mcp.ts` turns them into `isError: true` results with a stable code.
- Never send logs to stdout outside `src/logger.ts`; never log tokens, authorization headers or query strings.
- No new dependency without checking the standard library first and listing it in `THIRD_PARTY.md`.

## Traps

- If Chromium cannot reach the proxy (`ERR_PROXY_CONNECTION_FAILED`), check `--host-resolver-rules`: it must keep `EXCLUDE 127.0.0.1`.
- Chromium (headless shell) only binds via `--only-shell`; the local Playwright version must match the downloaded browser build (Playwright prints the expected path on mismatch — run `npx playwright install --only-shell chromium`).
- Tests bind their fixture on `127.0.0.1`; test config adds `127.0.0.0/8` to `ALLOWED_CIDRS`. Production defaults do not.
- In a read-only container, Chromium's profile/cache must live in `/tmp` (`HOME=/tmp`, `XDG_*_HOME=/tmp/...`). Writing anywhere else will fail.
