# SLA Monitoring Service (ADR-0016, ADR-0018). Build context: the repository root, e.g.
#   docker build -f apps/sla-monitoring-service/Dockerfile .
# Runs as one process, `node --import tsx src/main.ts`, like the integration tests.

FROM node:24-alpine AS base
WORKDIR /app
# pnpm in the version of packageManager in package.json.
COPY package.json ./
RUN npm install --global "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")" \
 && npm cache clean --force

# Production dependencies of the service and its workspace packages only.
# Manifests and the lockfile first, so this layer is rebuilt only when they change.
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY apps/sla-monitoring-service/package.json apps/sla-monitoring-service/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/http/package.json packages/http/
COPY packages/lifecycle/package.json packages/lifecycle/
COPY packages/messaging/package.json packages/messaging/
COPY packages/outbox/package.json packages/outbox/
# The pnpm store is a build cache, not part of the image.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --store-dir /pnpm/store --filter "@tt/sla-monitoring-service..."

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
# Dependencies (root virtual store and per-package links) change less often than the sources.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/sla-monitoring-service/node_modules ./apps/sla-monitoring-service/node_modules
COPY --from=deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=deps /app/packages/http/node_modules ./packages/http/node_modules
COPY --from=deps /app/packages/messaging/node_modules ./packages/messaging/node_modules
COPY --from=deps /app/packages/outbox/node_modules ./packages/outbox/node_modules
# Sources; tests, .env and node_modules are excluded by .dockerignore.
COPY tsconfig.base.json ./
COPY packages/contracts ./packages/contracts
COPY packages/db ./packages/db
COPY packages/http ./packages/http
COPY packages/lifecycle ./packages/lifecycle
COPY packages/messaging ./packages/messaging
COPY packages/outbox ./packages/outbox
COPY apps/sla-monitoring-service ./apps/sla-monitoring-service

# Files stay owned by root: the service can read its code but not change it.
USER node
WORKDIR /app/apps/sla-monitoring-service
EXPOSE 3004
CMD ["node", "--import", "tsx", "src/main.ts"]
