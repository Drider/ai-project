FROM node:24-slim AS build

WORKDIR /workspace

RUN corepack enable

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/api/package.json ./apps/api/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY apps/mobile/package.json ./apps/mobile/package.json
COPY packages/api-client/package.json ./packages/api-client/package.json
COPY packages/contracts/package.json ./packages/contracts/package.json

RUN pnpm install --frozen-lockfile --filter @gde/web...

COPY apps/web ./apps/web
COPY packages/api-client ./packages/api-client
COPY packages/contracts ./packages/contracts
COPY shared/appearance ./shared/appearance

RUN NUXT_PUBLIC_API_BASE_URL='' pnpm --filter @gde/web generate

FROM caddy:2-alpine

COPY --from=build /workspace/apps/web/.output/public /srv
COPY deploy/Caddyfile /etc/caddy/Caddyfile
