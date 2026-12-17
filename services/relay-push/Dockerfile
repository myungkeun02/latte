# syntax=docker/dockerfile:1.7
# Multi-stage lean Node 24 Alpine image for @ax-devstudio/relay-push
# Build from the monorepo root:
#   docker build -f services/relay-push/Dockerfile -t ax-devstudio/relay-push .

FROM node:24-alpine AS builder
WORKDIR /workspace

RUN corepack enable

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY services/relay-push/package.json services/relay-push/tsconfig.json ./services/relay-push/

RUN pnpm install --filter @ax-devstudio/relay-push... --frozen-lockfile

COPY services/relay-push/src ./services/relay-push/src
RUN pnpm --filter @ax-devstudio/relay-push build
RUN pnpm --filter @ax-devstudio/relay-push --prod deploy /app

FROM node:24-alpine AS runtime
WORKDIR /app

ENV NODE_ENV=production
ENV RELAY_HOST=0.0.0.0
ENV RELAY_PORT=8787

RUN addgroup -S relay && adduser -S -G relay relay \
  && mkdir -p /data /secrets \
  && chown -R relay:relay /data /secrets

COPY --from=builder --chown=relay:relay /app ./

USER relay
EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.RELAY_PORT||8787)+'/healthz').then(r=>{if(!r.ok)process.exit(1)}).catch(()=>process.exit(1))"

CMD ["node", "dist/main.js"]
