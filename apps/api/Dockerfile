FROM node:24-slim AS build

WORKDIR /workspace

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/mobile/package.json ./apps/mobile/package.json
COPY packages/api-client/package.json ./packages/api-client/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json

RUN pnpm install --frozen-lockfile --filter @gde/api...

COPY apps/api ./apps/api
COPY packages/contracts ./packages/contracts

RUN pnpm --filter @gde/api build \
  && pnpm deploy --filter=@gde/api --prod /out

FROM node:24-slim

ARG GIT_SHA=dev

ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=3000 \
    GIT_SHA=${GIT_SHA}

WORKDIR /app

COPY --from=build --chown=node:node /out/ ./
COPY --chown=node:node apps/api/scripts/backup-database.ts ./scripts/backup-database.ts
RUN mkdir -p /data && chown node:node /data

USER node

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/api/health').then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))"

CMD ["node", "dist/server.mjs"]
