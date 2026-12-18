# syntax=docker/dockerfile:1
FROM node:26-slim

ENV NODE_ENV=production \
    CHARTERFOLD_STATE_DIR=/state

WORKDIR /app

COPY package.json package-lock.json ./
COPY packages/core/package.json ./packages/core/package.json
COPY packages/cli/package.json ./packages/cli/package.json

RUN npm ci --omit=dev --workspace @charterfold/core --workspace charterfold \
    && npm cache clean --force \
    && mkdir -p /state \
    && chown node:node /state

COPY packages/core/src ./packages/core/src
COPY packages/cli/src ./packages/cli/src

USER node

ENTRYPOINT ["node", "/app/packages/cli/src/bin.ts"]
CMD ["--help"]
