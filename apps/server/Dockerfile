# syntax=docker/dockerfile:1
# MIPAAS API and worker (one image; the worker runs `node dist/worker.js`, migrations `node dist/cli/migrate.js`).
# Build context: the repository root (npm workspaces share one lockfile).
#   docker build -f apps/server/Dockerfile -t mipaas-server .

FROM node:26-alpine AS build
WORKDIR /srv
COPY package.json package-lock.json tsconfig.base.json ./
COPY apps/server/package.json apps/server/
COPY apps/mcp/package.json apps/mcp/
RUN npm ci --workspace @mipaas/server --include-workspace-root --no-audit --no-fund
COPY apps/server apps/server
RUN npm run build --workspace @mipaas/server

FROM node:26-alpine AS runtime
ENV NODE_ENV=production \
    APP_ENV=production \
    MIPAAS_DATA_DIR=/data \
    PORT=8080
WORKDIR /srv
COPY package.json package-lock.json ./
COPY apps/server/package.json apps/server/
COPY apps/mcp/package.json apps/mcp/
RUN npm ci --workspace @mipaas/server --omit=dev --no-audit --no-fund && npm cache clean --force \
    && mkdir -p /data && chown node:node /data
COPY --from=build --chown=node:node /srv/apps/server/dist apps/server/dist
COPY --chown=node:node apps/server/migrations apps/server/migrations

USER node
WORKDIR /srv/apps/server
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=3 \
    CMD wget -qO- http://127.0.0.1:8080/api/v1/ready > /dev/null || exit 1
CMD ["node", "dist/main.js"]
