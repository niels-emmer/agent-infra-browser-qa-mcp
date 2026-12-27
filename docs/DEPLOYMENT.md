# Deployment — server

Target host: `server` (`ssh server`, 192.0.2.10, user `deploy`, amd64).
Compose directory: `/home/deploy/docker/agent-infra-browser-qa-mcp/`.
Service URL: `http://192.0.2.10:8794` — LAN only, never behind nginx-proxy-manager, never internet-facing.

Placeholders: `server` = host alias, `deploy` = deploy user, `192.0.2.10` = host LAN IP, `192.168.1.0/24` = your LAN CIDR.

The host has **no npm/GitHub registry access**, so the image is built on the Mac for `linux/amd64` and shipped as an archive. (The same pattern is used by the other single-container services in this portfolio.)

## What runs

- One container `agent-infra-browser-qa-mcp`, image `agent-infra-browser-qa-mcp:latest`.
- Published port: `${LAN_IP}:${PORT:-8794}:8794` (LAN IP only; never `0.0.0.0`).
- Network: its own bridge network `agent-infra-browser-qa-mcp-net`. Not `proxy-net`; no other container joins it.
- Hardening: non-root (uid 10001), `read_only: true`, tmpfs `/tmp` (256 MB, `noexec,nosuid,nodev`), `cap_drop: ALL`, `no-new-privileges`, `mem_limit: 1g`, `pids_limit: 256`, `cpus: 1.0`, `init: true`, healthcheck on `/healthz`, `restart: unless-stopped`.
- No volumes, no persistent state.

## Host `.env`

`/home/deploy/docker/agent-infra-browser-qa-mcp/.env` (mode 600, gitignored, never rsynced from the repo):

```
MCP_TOKEN=<64 hex chars from `openssl rand -hex 32`>
LAN_IP=192.0.2.10
PORT=8794
PUBLIC_BASE_URL=http://192.0.2.10:8794
ALLOWED_CIDRS=192.168.1.0/24
MAX_CONCURRENCY=1
```

The service starts fail-closed: no `MCP_TOKEN` / `MCP_TOKEN_FILE` → it exits with an error.

## Deploy / update flow (from the Mac)

1. **Gate locally** — `npm run lint && npm run typecheck && npm test`.
2. **Check disk on the host before shipping** (the root fs has been near 90% before):
   ```sh
   ssh server 'df -h / | tail -1'
   ```
   The compressed image archive is roughly a few hundred MB (Chromium headless shell + OS libs). Keep at least ~1.5 GB free for load + running.
3. **Build for the host architecture**:
   ```sh
   docker buildx build --platform linux/amd64 -t agent-infra-browser-qa-mcp:latest --load .
   docker image ls agent-infra-browser-qa-mcp:latest --format '{{.ID}} {{.Size}}'
   ```
4. **Save + compress + ship the image**:
   ```sh
   docker save agent-infra-browser-qa-mcp:latest | gzip > /tmp/agent-infra-browser-qa-mcp-amd64.tar.gz
   rsync -av /tmp/agent-infra-browser-qa-mcp-amd64.tar.gz server:/tmp/
   ```
5. **Sync the deploy files** (repo minus git/node_modules/dist/tests; **never** `.env`):
   ```sh
   rsync -av --delete \
     --exclude '.git' --exclude 'node_modules' --exclude 'dist' --exclude 'dist-test' \
     --exclude 'test' --exclude 'coverage' --exclude '.env' --exclude '.env.*' \
     --include '.env.example' \
     ./ server:/home/deploy/docker/agent-infra-browser-qa-mcp/
   ```
   On the host the `.env` must already exist (created once, mode 600) — verify its mtime did not change after the sync.
6. **Load and start on the host** (no `--build` — the compose file names the image; keep the previous image id for rollback first):
   ```sh
   ssh server 'cd /home/deploy/docker/agent-infra-browser-qa-mcp && \
     docker image inspect agent-infra-browser-qa-mcp:latest --format "{{.Id}}" > /tmp/agent-infra-browser-qa-mcp-previous-image-id 2>/dev/null || true; \
     docker load -i /tmp/agent-infra-browser-qa-mcp-amd64.tar.gz && rm -f /tmp/agent-infra-browser-qa-mcp-amd64.tar.gz && \
     docker compose up -d --no-build'
   ```
7. **Verify** (see below).

## Verification checklist

```sh
# 1. Container up + healthy, hardening flags visible
ssh server 'docker ps --filter name=agent-infra-browser-qa-mcp --format "{{.Names}} {{.Status}} {{.Ports}}"'
ssh server 'docker inspect agent-infra-browser-qa-mcp --format "user={{.Config.User}} read_only={{.HostConfig.ReadonlyRootfs}} cap_drop={{.HostConfig.CapDrop}} sec={{.HostConfig.SecurityOpt}} mem={{.HostConfig.Memory}} nets={{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}"'

# 2. Bound to the LAN IP only (not 0.0.0.0)
ssh server 'ss -tlnp | grep 8794'

# 3. Health open; /mcp closed without token
curl -fsS http://192.0.2.10:8794/healthz
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://192.0.2.10:8794/mcp -H 'Content-Type: application/json' -d '{}'   # 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://192.0.2.10:8794/mcp -H 'Authorization: Bearer wrong' -H 'Content-Type: application/json' -d '{}'   # 401

# 4. MCP with the token (token from ~/.config/opencode/agent-infra.env on the Mac)
set -a; . ~/.config/opencode/agent-infra.env; set +a
curl -fsS http://192.0.2.10:8794/mcp -H "Authorization: Bearer $BROWSER_QA_MCP_TOKEN" \
  -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 400

# 5. Logs are structured JSON and contain no token
ssh server 'docker logs --tail 20 agent-infra-browser-qa-mcp'
```

## Rollback

The previous image id is saved in `/tmp/agent-infra-browser-qa-mcp-previous-image-id` before the load. To roll back:

```sh
ssh server 'docker tag $(cat /tmp/agent-infra-browser-qa-mcp-previous-image-id) agent-infra-browser-qa-mcp:latest && cd /home/deploy/docker/agent-infra-browser-qa-mcp && docker compose up -d --no-build'
```

There is no database, so there is no data to restore.

## Disk impact

Chromium headless shell + its OS libraries adds a few hundred MB compressed to the host. Check `df -h /` after loading; if space is tight, `docker image prune -f` (dangling images) and keep the previous `agent-infra-browser-qa-mcp` image only until the new one is verified.

## Secrets

- Token value exists only in `server:/home/deploy/docker/agent-infra-browser-qa-mcp/.env` (mode 600) and the operator's `~/.config/opencode/agent-infra.env` on the Mac (mode 600, `BROWSER_QA_MCP_TOKEN`).
- Never echo the token, never log it, never commit it. Generate with `openssl rand -hex 32`; rotate by changing both files and restarting the container (`docker compose up -d --force-recreate`) plus restarting OpenCode's service so it picks up the new env.
- The compose bind is LAN-only; there is no TLS. Bearer tokens cross the LAN in plain HTTP by design (LAN-only service — accepted risk AR-3 in the threat model).

## OpenCode client registration (Mac)

- `~/.config/opencode/agent-infra.env` → `BROWSER_QA_MCP_TOKEN=...` (mode 600), sourced from `~/.zshenv` (guarded `set -a` block).
- `~/.config/opencode/opencode.json` → `mcp.servers.browser-qa-mcp`:
  ```json
  "browser-qa-mcp": {
    "type": "remote",
    "url": "http://192.0.2.10:8794/mcp",
    "headers": { "Authorization": "Bearer {env:BROWSER_QA_MCP_TOKEN}" },
    "disabled": false
  }
  ```
- Restart the OpenCode service from a fresh shell so `{env:BROWSER_QA_MCP_TOKEN}` resolves (`opencode service restart`).

## Keyward + NanoClaw (suite integration)

- **Keyward:** backend entry `{"name":"browser-qa-mcp","url":"http://192.0.2.10:8794/mcp","token_file":"/run/secrets/browser-qa-mcp_token"}` in `KEYWARD_BACKENDS`, with the token file in the keyward tokens dir. Tools appear as `browser-qa-mcp__<tool>`.
- **NanoClaw (workstation):** same generic stdio bridge as the other suite services — `command: node`, `args: ["/workspace/agent/scripts/agent-infra-mcp-stdio.mjs"]`, env `AGENT_INFRA_MCP_NAME=browser-qa-mcp`, `AGENT_INFRA_MCP_URL=http://192.0.2.10:8794/mcp`, `AGENT_INFRA_MCP_TOKEN`, `NO_PROXY`/`no_proxy` = the server LAN IP; token file `<group>/browser-qa-mcp.token`.

## Offboarding

See [INSTALL.md](../INSTALL.md#offboarding-removing-the-service).
