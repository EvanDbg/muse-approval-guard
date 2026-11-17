# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
# Toolchain retained only in build stages; sodium-native ships Linux ARM64 prebuilds.
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ cmake pkg-config ca-certificates && rm -rf /var/lib/apt/lists/*
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && node -e "require('sodium-native'); require('ws')"

FROM dependencies AS tested
COPY src ./src
COPY test ./test
COPY public ./public
COPY scripts ./scripts
RUN mkdir -p /test-tmp && chown node:node /test-tmp
USER node
ENV TMPDIR=/test-tmp
RUN npm test

FROM node:22-bookworm-slim AS runtime
ENV NODE_ENV=production NODE_OPTIONS=--max-old-space-size=128
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 && rm -rf /var/lib/apt/lists/* && mkdir -p /app/data /app/config /app/secrets && chown node:node /app/data
COPY --from=tested --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node scripts ./scripts
USER 1000:1000
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 CMD ["node", "src/health.cjs"]
STOPSIGNAL SIGTERM
CMD ["node", "src/main.cjs"]
