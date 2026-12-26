# Third-party dependencies

Runtime and build-time packages. Versions are pinned exactly in `package.json`; the lockfile is committed.

## Runtime

| Package | Version | License | Purpose |
| --- | --- | --- | --- |
| `@modelcontextprotocol/sdk` | 1.32.3 | MIT | MCP server + Streamable HTTP transport |
| `playwright` | 1.66.1 | Apache-2.0 | Headless Chromium automation |
| `express` | 5.3.0 | MIT | HTTP server for `/mcp`, `/healthz`, `/openapi.json` |
| `zod` | 4.6.7 | MIT | Tool input validation + JSON Schema generation |

### Bundled in the runtime container

| Component | Version | License |
| --- | --- | --- |
| Node.js | 22 (Debian bookworm-slim base image) | MIT |
| Chromium Headless Shell (Playwright build 1260) | 161.0.8219.4 | BSD-3-Clause and others (Chromium) |
| Debian OS libraries installed by `playwright install-deps chromium` | bookworm | various OSI-approved |

## Development

| Package | Version | License |
| --- | --- | --- |
| `typescript` | 5.9.3 | Apache-2.0 |
| `tsx` | 4.23.16 | MIT |
| `eslint` | 10.17.0 | MIT |
| `@eslint/js` | 10.0.1 | MIT |
| `typescript-eslint` | 8.77.0 | MIT |
| `globals` | 17.15.1 | MIT |
| `@types/node` | 22.20.8 | MIT |
| `@types/express` | 5.0.6 | MIT |

Transitive dependencies are MIT/ISC/BSD/Apache-2.0/MPL-2.0 (from the pinned lockfile). No AGPL or unlicensed runtime dependency is used. `npm audit --audit-level=high` runs in CI.
