# syntax=docker/dockerfile:1
FROM node:26-slim AS console-build

WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/console/package.json ./packages/console/package.json
RUN npm ci --workspace @charterfold/console
COPY packages/console/index.html packages/console/vite.config.ts packages/console/tsconfig.json ./packages/console/
COPY packages/console/src ./packages/console/src
COPY packages/console/public ./packages/console/public
RUN npm run build -w @charterfold/console

FROM node:26-slim

ENV NODE_ENV=production \
    CHARTERFOLD_STATE_DIR=/state

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json ./packages/core/package.json
COPY packages/cli/package.json ./packages/cli/package.json
COPY packages/server/package.json ./packages/server/package.json

RUN npm ci --omit=dev --workspace @charterfold/core --workspace charterfold --workspace @charterfold/server \
    && npm cache clean --force \
    && mkdir -p /state \
    && chown node:node /state

COPY packages/core/src ./packages/core/src
COPY packages/cli/src ./packages/cli/src
COPY packages/server/src ./packages/server/src
COPY templates/workloads ./templates/workloads
COPY templates/runtime ./templates/runtime
COPY --from=console-build /app/packages/console/dist ./packages/console/dist

USER node

ENTRYPOINT ["node", "/app/packages/server/src/entrypoint.ts"]
CMD ["--help"]
