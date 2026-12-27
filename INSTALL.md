# Install browser-qa-mcp into your agent

## Ask your agent

Copy this prompt (replace `192.0.2.10` with your server's LAN address):

```
Install the browser-qa-mcp MCP server for me.

Read these first:
- https://raw.githubusercontent.com/niels-emmer/browser-qa-mcp/main/INSTALL.md
- https://raw.githubusercontent.com/niels-emmer/browser-qa-mcp/main/API.md

Server: http://192.0.2.10:8788/mcp  (MCP Streamable HTTP)
Auth:   Authorization: Bearer $BROWSERQA_MCP_TOKEN   (token in ~/.config/opencode/browserqa.env)

Add it to my OpenCode MCP config as mcp.servers.browser-qa-mcp (type remote), then verify
with initialize + tools/list and call inspect_page on a page. Tell me what it can do.
```

## Manual steps

1. On the Mac, ensure `BROWSERQA_MCP_TOKEN=<host MCP_TOKEN>` is in `~/.config/opencode/browserqa.env` (mode 600, sourced from `~/.zshenv`).
2. Add to `~/.config/opencode/opencode.json` under `mcp.servers`:

   ```json
   "browser-qa-mcp": {
     "type": "remote",
     "url": "http://192.0.2.10:8788/mcp",
     "headers": { "Authorization": "Bearer {env:BROWSERQA_MCP_TOKEN}" },
     "disabled": false
   }
   ```

3. Restart the OpenCode service from a fresh shell when convenient (`opencode service restart`).
4. Verify:

   ```sh
   curl -fsS http://192.0.2.10:8788/healthz
   curl -s -o /dev/null -w '%{http_code}\n' -X POST http://192.0.2.10:8788/mcp -H 'Content-Type: application/json' -d '{}'   # 401
   ```

   Then `initialize` + `tools/list` with the bearer token lists 5 tools.

5. Ask your agent to call `inspect_page` on `https://niels-emmer.github.io/agent-infra/` and report console errors, title and status.

## Notes for agents

- Only `GET /healthz` is unauthenticated.
- Tool list: `inspect_page`, `screenshot`, `evaluate`, `a11y`, `run_flow`. Console errors and failed requests come back from `inspect_page` (pass `include_requests: true` for the request list).
- Every call takes a URL and runs in a fresh, stateless browser context. Private ranges are denied by default; allow your LAN with `ALLOWED_CIDRS` (e.g. `192.168.1.0/24`); loopback needs an explicit `ALLOWED_CIDRS`.
- Raw `curl` calls to `/mcp` need `Accept: application/json, text/event-stream`.
- NanoClaw (workstation) reaches this service through a local stdio bridge (`browserqa-mcp-stdio.mjs`) because the container's opencode keys remote-MCP bearer headers per host.
