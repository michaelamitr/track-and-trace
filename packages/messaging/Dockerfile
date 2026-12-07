# nats-setup (ADR-0016, rule 2): creates or updates the stream and
# the durable consumers declared in @tt/messaging. Built from the package that owns
# that config, not from a service. Build context: the repository root, e.g.
#   docker build -f packages/messaging/Dockerfile .
# Runs once and exits: `node --import tsx src/setup-cli.ts`; needs only NATS_URL.

FROM node:24-alpine AS base
WORKDIR /app
# pnpm in the version of packageManager in package.json.
COPY package.json ./
RUN npm install --global "pnpm@$(node -p "require('./package.json').packageManager.split('@')[1]")" \
 && npm cache clean --force

# Production dependencies of @tt/messaging and @tt/contracts only.
# Manifests and the lockfile first, so this layer is rebuilt only when they change.
FROM base AS deps
COPY pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/contracts/package.json packages/contracts/
COPY packages/messaging/package.json packages/messaging/
# The pnpm store is a build cache, not part of the image.
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --prod --store-dir /pnpm/store --filter "@tt/messaging..."

FROM node:24-alpine
ENV NODE_ENV=production
WORKDIR /app
# Dependencies (root virtual store and per-package links) change less often than the sources.
COPY --from=deps /app/node_modules ./node_modules
COPY --from=deps /app/packages/contracts/node_modules ./packages/contracts/node_modules
COPY --from=deps /app/packages/messaging/node_modules ./packages/messaging/node_modules
# Sources; tests, .env and node_modules are excluded by .dockerignore.
COPY tsconfig.base.json ./
COPY packages/contracts ./packages/contracts
COPY packages/messaging ./packages/messaging

# Files stay owned by root: the setup can read its code but not change it.
USER node
WORKDIR /app/packages/messaging
CMD ["node", "--import", "tsx", "src/setup-cli.ts"]
