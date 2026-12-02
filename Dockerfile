# ─── Stage 1: Build admin UI ───────────────────────────────────
FROM --platform=$BUILDPLATFORM node:26-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216 AS builder

WORKDIR /app

ENV npm_config_ignore_scripts=true

# The pinned base predates Alpine's zlib security fixes.
RUN apk add --no-cache 'zlib>=1.4-r0'

COPY admin/package.json admin/package-lock.json ./admin/
RUN cd admin && npm ci

COPY admin/ ./admin/
COPY shared/ ./shared/
RUN cd admin && npm run build

# ─── Stage 2: Production runtime ──────────────────────────────
FROM node:26-alpine@sha256:8996bb5821d62a8fd9bb27c1cb07462f3fdce6e47d640c6a881ead0b064ce216

WORKDIR /app

ENV npm_config_ignore_scripts=true

# Install the container process manager from its dedicated dependency lock
COPY docker/pm2/package.json docker/pm2/package-lock.json /opt/pm2/
# Node's pinned base bundles npm 11.20.0 with vulnerable brace-expansion and undici.
RUN npm install --global npm@12.2.2 \
    && npm ci --omit=dev --prefix /opt/pm2
ENV PATH="/opt/pm2/node_modules/.bin:${PATH}"
# PM2 otherwise calls version.pm2.io daily with TLS verification disabled
ENV PM2_DISABLE_VERSION_CHECK=1
# pm2-runtime needs a writable PM2 home.
ENV PM2_HOME=/opt/pm2-home
RUN mkdir -p "$PM2_HOME" && chown 1000:1000 "$PM2_HOME"

# zip/unzip are used by src/backup-service.js for archive create/restore.
# The OpenSSL minimums pull in the fix for CVE-2026-124709 ahead of the base image.
RUN apk add --no-cache zip unzip 'zlib>=1.4-r0' 'libcrypto3>=3.5.9-r2' 'libssl3>=3.5.9-r2'

# Prepare writable application storage before adding dependencies or code.
RUN mkdir -p data logs && chown 1000:1000 /app data logs
USER 1000:1000

# Install production dependencies as the runtime user.
COPY --chown=1000:1000 package.json package-lock.json ./
RUN npm ci --omit=dev

# npm is only used at build time. Drop its bundled tooling from the runtime image.
USER root
RUN rm -rf /usr/local/lib/node_modules/npm \
    && rm -f /usr/local/bin/npm /usr/local/bin/npx
USER 1000:1000

# Copy application code
COPY --chown=1000:1000 server.js ecosystem.config.cjs ./
# Seed config (safe dry-run defaults); operator config.json stays excluded
COPY --chown=1000:1000 config.example.json ./
COPY --chown=1000:1000 src/ ./src/
COPY --chown=1000:1000 shared/ ./shared/
COPY --chown=1000:1000 engines/ ./engines/
# Ordered gateway-then-engines stop, run by docker-entrypoint.sh on SIGTERM
COPY --chown=1000:1000 scripts/pm2-stack.js ./scripts/pm2-stack.js
# Archive and reset paper books after an operator stops the gateway.
COPY --chown=1000:1000 scripts/reset-up-dip-paper.js ./scripts/reset-up-dip-paper.js

# Copy built admin UI from builder stage
COPY --chown=1000:1000 --from=builder /app/admin/dist ./admin/dist

COPY --chmod=755 docker-entrypoint.sh /docker-entrypoint.sh

EXPOSE 5570

ENTRYPOINT ["/docker-entrypoint.sh"]
