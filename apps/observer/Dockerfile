FROM node:24-slim AS build
WORKDIR /workspace
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/observer/package.json ./apps/observer/package.json
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/mobile/package.json ./apps/mobile/package.json
COPY packages/api-client/package.json ./packages/api-client/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json
RUN pnpm install --frozen-lockfile --filter @gde/observer...
COPY apps/observer ./apps/observer
RUN pnpm deploy --filter=@gde/observer --prod /out

FROM node:24-slim
WORKDIR /app
COPY --from=build --chown=node:node /out/ ./
RUN mkdir -p /data && chown -R node:node /app /data
USER node
ENV NODE_ENV=production MONITORING_PORT=3100 MONITORING_DB=/data/telemetry.sqlite
EXPOSE 3100
CMD ["node", "src/server.ts"]
