# syntax=docker/dockerfile:1
FROM node:22-bookworm-slim AS dependencies
WORKDIR /app
# Build toolchain retained only in build stages; sodium-native ships prebuilds for linux/amd64 and linux/arm64.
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

FROM node:22-bookworm-slim AS muse-cli-builder
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-venv python3-pip ca-certificates && rm -rf /var/lib/apt/lists/*
RUN python3 -m venv /opt/muse-cli-venv \
    && /opt/muse-cli-venv/bin/pip install --no-cache-dir --upgrade pip \
    && /opt/muse-cli-venv/bin/pip install --no-cache-dir "muse-cli>=0.3.33,<1" \
    && /opt/muse-cli-venv/bin/muse-cli --version

FROM node:22-bookworm-slim AS runtime
LABEL org.opencontainers.image.title="Muse Approval Guard" \
      org.opencontainers.image.description="Multi-account Muse approval guard with native email/password auto-relogin, Cookie fallback, web first-boot setup, Telegram alerts, Agent API, and integrated muse-cli HTTP bridge" \
      org.opencontainers.image.source="https://github.com/EvanDbg/muse-approval-guard" \
      org.opencontainers.image.url="https://github.com/EvanDbg/muse-approval-guard"
ENV NODE_ENV=production \
    NODE_OPTIONS=--max-old-space-size=256 \
    MUSE_DATA_DIR=/app/data \
    MUSE_SECRETS_DIR=/app/secrets \
    MUSE_MULTI_ACCOUNT=true \
    MUSE_ADMIN_ENABLED=true \
    MUSE_ADMIN_ALLOW_SETUP=true \
    MUSE_ADMIN_HOST=0.0.0.0 \
    MUSE_ADMIN_PORT=8789 \
    MUSE_NOTIFICATION_POLICY=cookie_once \
    MUSE_CLI_BIN=/opt/muse-cli-venv/bin/muse-cli \
    MUSE_NO_UPDATE_CHECK=1
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates libstdc++6 python3 && rm -rf /var/lib/apt/lists/* && mkdir -p /app/data /app/config /app/secrets /app/admin-auth && chown 1000:1000 /app/data /app/admin-auth && chmod 700 /app/data /app/admin-auth
COPY --from=muse-cli-builder --chown=node:node /opt/muse-cli-venv /opt/muse-cli-venv
COPY --from=dependencies --chown=node:node /app/node_modules ./node_modules
COPY --chown=node:node package.json package-lock.json ./
COPY --chown=node:node src ./src
COPY --chown=node:node public ./public
COPY --chown=node:node scripts ./scripts
USER 1000:1000
RUN /opt/muse-cli-venv/bin/muse-cli --version
EXPOSE 8789
VOLUME ["/app/data"]
HEALTHCHECK --interval=15s --timeout=5s --start-period=20s --retries=3 CMD ["node", "src/health.cjs"]
STOPSIGNAL SIGTERM
CMD ["node", "src/main.cjs"]
