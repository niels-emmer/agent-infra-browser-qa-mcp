# Install browser-qa-mcp into your agent

Part of the [agent-infra](https://github.com/niels-emmer/agent-infra) suite. Placeholders: `server` is your Linux host, `deploy` its deploy user, and `192.0.2.10` is your server's LAN IP.

## Ask your agent

Copy this prompt:

```
Install the agent-infra browser-qa-mcp MCP server for me.

Read these first:
- https://raw.githubusercontent.com/niels-emmer/agent-infra-browser-qa-mcp/main/INSTALL.md
- https://raw.githubusercontent.com/niels-emmer/agent-infra-browser-qa-mcp/main/API.md
- https://raw.githubusercontent.com/niels-emmer/agent-infra-browser-qa-mcp/main/AGENT-USAGE.md

Server: http://192.0.2.10:8794/mcp  (MCP Streamable HTTP)
Auth:   Authorization: Bearer $BROWSER_QA_MCP_TOKEN   (token in ~/.config/opencode/agent-infra.env)

Add it to my OpenCode MCP config as mcp.servers.browser-qa-mcp (type remote), then verify
with initialize + tools/list and call the `help` tool. Tell me what it can do.

Then make the usage rules always-on: copy the block from AGENT-USAGE.md into my
agent's global instructions. For OpenCode, write it to
`~/.config/opencode/instructions/agent-infra-browser-qa-mcp.md` and add that path to the
`instructions` array in `~/.config/opencode/opencode.json`. For other hosts, append
the delimited block to my global `AGENTS.md` (or `CLAUDE.md` for Claude Code),
replacing any existing block between the `agent-infra:browser-qa-mcp:start`/`agent-infra:browser-qa-mcp:end`
markers. Confirm the instruction file is loaded and call `help`.
```

## Manual steps

1. Make sure the token is in `~/.config/opencode/agent-infra.env` (mode 600):
   `BROWSER_QA_MCP_TOKEN=<the host MCP_TOKEN>`.
   `~/.zshenv` sources `agent-infra.env` (`set -a; . …; set +a`) so the OpenCode service sees it.
2. Add to `~/.config/opencode/opencode.json` under `mcp.servers`:

   ```json
   "browser-qa-mcp": {
     "type": "remote",
     "url": "http://192.0.2.10:8794/mcp",
     "headers": { "Authorization": "Bearer {env:BROWSER_QA_MCP_TOKEN}" },
     "disabled": false
   }
   ```

3. Restart the OpenCode service from a fresh shell when convenient (`opencode service restart`).
4. Verify:

   ```sh
   curl -fsS http://192.0.2.10:8794/healthz
   curl -s -o /dev/null -w '%{http_code}\n' -X POST http://192.0.2.10:8794/mcp -H 'Content-Type: application/json' -d '{}'   # 401
   ```

   Then `initialize` + `tools/list` with the bearer token lists 6 tools.
5. Ask your agent to call `help`, then `inspect_page` on `https://niels-emmer.github.io/agent-infra/` and report console errors, title and status.
6. Install the usage rules so the agent checks rendered pages before saying "done":
   - **OpenCode:** copy the block from `AGENT-USAGE.md` to `~/.config/opencode/instructions/agent-infra-browser-qa-mcp.md` and add that path to the `instructions` array in `~/.config/opencode/opencode.json`.
   - **Other hosts:** append the delimited block (`agent-infra:browser-qa-mcp:start` … `agent-infra:browser-qa-mcp:end`) to your global `AGENTS.md` (or `CLAUDE.md` for Claude Code), replacing any existing block between the markers.

## Notes for agents

- Only `GET /healthz` is unauthenticated.
- Tool list: `help`, `inspect_page`, `screenshot`, `evaluate`, `a11y`, `run_flow`. Console errors and failed requests come back from `inspect_page` (pass `include_requests: true` for the request list).
- Every call takes a URL and runs in a fresh, stateless browser context. Private ranges are denied by default except `ALLOWED_CIDRS` on the server; loopback needs an explicit entry.
- Raw `curl` calls to `/mcp` need `Accept: application/json, text/event-stream`.
- NanoClaw (workstation) reaches this service through the suite's generic stdio bridge (`agent-infra-mcp-stdio.mjs`) because the container's opencode keys remote-MCP bearer headers per host.
- Usage contract: `AGENT-USAGE.md` (mirrored in MCP `instructions` and tool descriptions).

## Offboarding (removing the service)

1. **OpenCode:** remove `mcp.servers.browser-qa-mcp` from `~/.config/opencode/opencode.json`; delete the `BROWSER_QA_MCP_TOKEN` line from `~/.config/opencode/agent-infra.env`; restart the OpenCode service.
2. **NanoClaw:** `ncl groups config remove-mcp-server --id <group-id> --name browser-qa-mcp`; delete `browser-qa-mcp.token` from the group folder; sync `container.json`; restart the group.
3. **Keyward:** remove the `browser-qa-mcp` backend from `KEYWARD_BACKENDS` and delete `/run/secrets/browser-qa-mcp_token`; restart keyward.
4. **Atlas:** unregister the service (`DELETE /v1/services/{id}`).
5. **Host:** `cd /home/deploy/docker/agent-infra-browser-qa-mcp && docker compose down`; delete the deploy dir and `docker rmi agent-infra-browser-qa-mcp:latest`.
6. **Usage rules:** delete `~/.config/opencode/instructions/agent-infra-browser-qa-mcp.md` and its path from the `instructions` array in `~/.config/opencode/opencode.json`, or delete the `agent-infra:browser-qa-mcp:start` … `agent-infra:browser-qa-mcp:end` block from your global `AGENTS.md` / `CLAUDE.md`.
7. **Bookkeeping:** remove the rows from gbrain `notes/home-lan-services` and the `agent-infra-browser-qa-mcp` entry from the environment snapshot.
