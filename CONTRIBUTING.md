# Contributing

1. Open an issue or start a branch from `main`.
2. Read `AGENTS.md` and `docs/ARCHITECTURE.md` first — the invariants there (egress proxy, URL policy, fail-closed auth, read-only runtime) are not optional.
3. Install and run the gates locally:
   ```sh
   npm ci
   npx playwright install --only-shell chromium
   npm run lint && npm run typecheck && npm test
   ```
4. Keep changes small and focused. New tools or arguments need: zod schema + description in `src/mcp.ts`, implementation in `src/capture.ts`, tests in `test/tools.test.ts` and `test/mcp.test.ts`, and updates to `README.md` + `API.md` in the same change.
5. Any change to the URL policy, egress proxy, auth, container hardening or browser launch flags must update `docs/threat-models/browser-qa-mcp.md`.
6. Commit bodies for non-trivial changes include `[ai]` and a short lifecycle report. No secrets, no PII, no `.env` in commits.
7. Pull requests must pass CI (lint, typecheck, build, tests, `npm audit --audit-level=high`).
