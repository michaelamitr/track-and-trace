# Notification Service (ADR-0016, ADR-0019). Build context: the repository root, e.g.
#   docker build -f apps/notification-service/Dockerfile .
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
COPY apps/notification-service/package.json apps/notification-service/
COPY packages/contracts/package.json packages/contracts/
COPY packages/db/package.json packages/db/
COPY packages/http/package.json packages/http/
COPY packages/lifecycle/package.json packages/lifecycle/
COPY packages/messaging/package.json packages/messaging/
# The pnpm store is a build cache, not part of the image.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --store-dir /pnpm/store --filter "@tt/notification-service..."

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
# Dependencies (root virtual store and per-package links) change less often than the sources.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/apps/notification-service/node_modules ./apps/notification-service/node_modules
COPY --from=deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=deps /app/packages/db/node_modules ./packages/db/node_modules
COPY --from=deps /app/packages/http/node_modules ./packages/http/node_modules
COPY --from=deps /app/packages/messaging/node_modules ./packages/messaging/node_modules
# Sources; tests, .env and node_modules are excluded by .dockerignore.
COPY tsconfig.base.json ./
COPY packages/contracts ./packages/contracts
COPY packages/db ./packages/db
COPY packages/http ./packages/http
COPY packages/lifecycle ./packages/lifecycle
COPY packages/messaging ./packages/messaging
COPY apps/notification-service ./apps/notification-service

# Files stay owned by root: the service can read its code but not change it.
USER node
WORKDIR /app/apps/notification-service
EXPOSE 3005
CMD ["node", "--import", "tsx", "src/main.ts"]
