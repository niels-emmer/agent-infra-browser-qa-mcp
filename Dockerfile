# syntax=docker/dockerfile:1

# ---- build stage ------------------------------------------------------------
FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# ---- runtime stage ----------------------------------------------------------
FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HOME=/tmp \
    TMPDIR=/tmp \
    XDG_CACHE_HOME=/tmp/.cache \
    XDG_CONFIG_HOME=/tmp/.config \
    BIND_HOST=0.0.0.0 \
    PORT=8794
WORKDIR /app

# Install headless Chromium (shell only — smallest download) plus the OS
# libraries it needs. The browser lives in the image at /ms-playwright; the
# container root filesystem can stay read-only because the profile/cache/tmp
# all go to the writable /tmp tmpfs (HOME=/tmp).
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund \
 && npx playwright install-deps chromium \
 && npx playwright install --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm /root/.cache /tmp/*

RUN groupadd --system --gid 10001 app \
 && useradd --system --uid 10001 --gid app --home-dir /home/app --create-home --shell /usr/sbin/nologin app \
 && chown -R app:app /ms-playwright

COPY --from=build /app/dist ./dist

USER 10001:10001
EXPOSE 8794

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:8794/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"]

CMD ["node", "dist/index.js"]
