# Deployment — server

Target host: `server` (`ssh server`, 192.0.2.10, user `deploy`, amd64).
Compose directory: `/home/deploy/docker/browser-qa-mcp/`.
Service URL: `http://192.0.2.10:8788` — LAN only, never behind nginx-proxy-manager, never internet-facing.

Placeholders: `server` = host alias, `deploy` = deploy user, `192.0.2.10` = host LAN IP, `192.168.1.0/24` = your LAN CIDR.

The host has **no npm/GitHub registry access**, so the image is built on the Mac for `linux/amd64` and shipped as an archive. (The same pattern is used by other single-container services in this portfolio.)

## What runs

- One container `browser-qa-mcp`, image `browser-qa-mcp:latest`.
- Published port: `192.0.2.10:${PORT:-8788}:8788` (LAN IP only; never `0.0.0.0`).
- Network: its own bridge network `browser-qa-net`. Not `proxy-net`; no other container joins it.
- Hardening: non-root (uid 10001), `read_only: true`, tmpfs `/tmp` (256 MB, `noexec,nosuid,nodev`), `cap_drop: ALL`, `no-new-privileges`, `mem_limit: 1g`, `pids_limit: 256`, `cpus: 1.0`, `init: true`, healthcheck on `/healthz`, `restart: unless-stopped`.
- No volumes, no persistent state.

## Host `.env`

`/home/deploy/docker/browser-qa-mcp/.env` (mode 600, gitignored, never rsynced from the repo):

```
MCP_TOKEN=<64 hex chars from `openssl rand -hex 32`>
LAN_IP=192.0.2.10
PORT=8788
PUBLIC_BASE_URL=http://192.0.2.10:8788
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
   docker buildx build --platform linux/amd64 -t browser-qa-mcp:latest --load .
   docker image ls browser-qa-mcp:latest --format '{{.ID}} {{.Size}}'
   ```
4. **Save + compress + ship the image**:
   ```sh
   docker save browser-qa-mcp:latest | gzip > /tmp/browser-qa-mcp-amd64.tar.gz
   rsync -av /tmp/browser-qa-mcp-amd64.tar.gz server:/tmp/
   ```
5. **Sync the deploy files** (repo minus git/node_modules/dist/tests; **never** `.env`):
   ```sh
   rsync -av --delete \
     --exclude '.git' --exclude 'node_modules' --exclude 'dist' --exclude 'dist-test' \
     --exclude 'test' --exclude 'coverage' --exclude '.env' --exclude '.env.*' \
     --include '.env.example' \
     ./ server:/home/deploy/docker/browser-qa-mcp/
   ```
   On the host the `.env` must already exist (created once, mode 600) — verify its mtime did not change after the sync.
6. **Load and start on the host** (no `--build` — `docker compose up -d` uses the loaded image; keep the previous image id for rollback first):
   ```sh
   ssh server 'cd /home/deploy/docker/browser-qa-mcp && \
     docker image inspect browser-qa-mcp:latest --format "{{.Id}}" > /tmp/browser-qa-previous-image-id 2>/dev/null || true; \
     docker load -i /tmp/browser-qa-mcp-amd64.tar.gz && rm -f /tmp/browser-qa-mcp-amd64.tar.gz && \
     docker compose up -d --no-build'
   ```
7. **Verify** (see below).

## Verification checklist

```sh
# 1. Container up + healthy, hardening flags visible
ssh server 'docker ps --filter name=browser-qa-mcp --format "{{.Names}} {{.Status}} {{.Ports}}"'
ssh server 'docker inspect browser-qa-mcp --format "user={{.Config.User}} read_only={{.HostConfig.ReadonlyRootfs}} cap_drop={{.HostConfig.CapDrop}} sec={{.HostConfig.SecurityOpt}} mem={{.HostConfig.Memory}} nets={{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}"'

# 2. Bound to the LAN IP only (not 0.0.0.0)
ssh server 'ss -tlnp | grep 8788'

# 3. Health open; /mcp closed without token
curl -fsS http://192.0.2.10:8788/healthz
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://192.0.2.10:8788/mcp -H 'Content-Type: application/json' -d '{}'   # 401
curl -s -o /dev/null -w '%{http_code}\n' -X POST http://192.0.2.10:8788/mcp -H 'Authorization: Bearer wrong' -H 'Content-Type: application/json' -d '{}'   # 401

# 4. MCP with the token (token from ~/.config/opencode/browserqa.env on the Mac)
set -a; . ~/.config/opencode/browserqa.env; set +a
curl -fsS http://192.0.2.10:8788/mcp -H "Authorization: Bearer $BROWSERQA_MCP_TOKEN" \
  -H 'Accept: application/json, text/event-stream' -H 'Content-Type: application/json' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' | head -c 400

# 5. Logs are structured JSON and contain no token
ssh server 'docker logs --tail 20 browser-qa-mcp'
```

## Rollback

The previous image id is saved in `/tmp/browser-qa-previous-image-id` before the load. To roll back:

```sh
ssh server 'docker tag $(cat /tmp/browser-qa-previous-image-id) browser-qa-mcp:latest && cd /home/deploy/docker/browser-qa-mcp && docker compose up -d --no-build'
```

There is no database, so there is no data to restore.

## Disk impact

Chromium headless shell + its OS libraries adds a few hundred MB compressed to the host. Check `df -h /` after loading; if space is tight, `docker image prune -f` (dangling images) and keep the previous browser-qa-mcp image only until the new one is verified.

## Secrets

- Token value exists only in `server:/home/deploy/docker/browser-qa-mcp/.env` (mode 600) and `~/.config/opencode/browserqa.env` on the Mac (mode 600, `BROWSERQA_MCP_TOKEN`).
- Never echo the token, never log it, never commit it. Generate with `openssl rand -hex 32`; rotate by changing both files and restarting the container (`docker compose up -d --force-recreate`) plus restarting OpenCode's service so it picks up the new env.
- The compose bind is LAN-only; there is no TLS. Bearer tokens cross the LAN in plain HTTP by design (LAN-only service — accepted risk AR-3 in the threat model).

## OpenCode client registration (Mac)

- `~/.config/opencode/browserqa.env` → `BROWSERQA_MCP_TOKEN=...` (mode 600), sourced from `~/.zshenv` (guarded `set -a` block, same pattern as `cyd.env`).
- `~/.config/opencode/opencode.json` → `mcp.servers.browser-qa-mcp`:
  ```json
  "browser-qa-mcp": {
    "type": "remote",
    "url": "http://192.0.2.10:8788/mcp",
    "headers": { "Authorization": "Bearer {env:BROWSERQA_MCP_TOKEN}" },
    "disabled": false
  }
  ```
- Restart the OpenCode service from a fresh shell so `{env:BROWSERQA_MCP_TOKEN}` resolves (`opencode service restart`).
- NanoClaw (workstation) registration is separate — `~/nanoclaw/groups/agent-dm/container.json` `mcpServers` — and only after explicit approval.
