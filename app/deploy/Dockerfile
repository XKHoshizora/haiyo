# syntax=docker/dockerfile:1
#
# Agent Family: one image with the service, the web client it serves (same origin) and the admin app it serves on the
# admin host (ADMIN_ORIGIN).
# Build context: the REPOSITORY ROOT (the paths below are relative to it):
#   docker build -f app/deploy/Dockerfile -t agent-family .
# What enters the context is decided by app/deploy/Dockerfile.dockerignore (a whitelist).

# --- 1. the web client: app/web -> static files ------------------------------------------
FROM node:24-slim AS web
WORKDIR /build/app/web
COPY app/web/package.json app/web/package-lock.json ./
RUN npm ci
COPY app/web/ ./
# The connector's sources: the web build bundles them into the one file the site hands out (dist/haiyo-connect.mjs).
COPY app/connector/ /build/app/connector/
# What the web client and the service both read (official vendor addresses): app/shared, beside app/web as in the repository.
COPY app/shared/ /build/app/shared/
RUN npm run build

# --- 1b. the admin app: app/admin -> static files (served on ADMIN_ORIGIN's host only) ----
FROM node:24-slim AS admin
WORKDIR /build/app/admin
COPY app/admin/package.json app/admin/package-lock.json ./
RUN npm ci
COPY app/admin/ ./
COPY app/shared/admin-copy.mjs app/shared/answers.mjs /build/app/shared/
RUN npm run build

# --- 2. the service: app/service (TypeScript) -> dist/ ------------------------------------
FROM node:24-slim AS service
WORKDIR /build/app/service
COPY app/service/package.json app/service/package-lock.json ./
RUN npm ci
COPY app/service/tsconfig.json app/service/tsconfig.build.json ./
COPY app/service/src ./src
# What the service shares with the web client as code (app/shared/display-fences.mjs, addresses.mjs), beside app/service as in the repository.
COPY app/shared/ /build/app/shared/
RUN npm run build

# --- 3. what runs: production dependencies, the build, migrations, both apps' files -------
FROM node:24-slim
# ADMIN_DIST is read only with ADMIN_ORIGIN set: without it the admin files sit in the image unserved.
ENV NODE_ENV=production \
    PORT=3000 \
    WEB_DIST=/app/web \
    ADMIN_DIST=/app/admin \
    BLOB_DIR=/data/blobs
WORKDIR /app/service
COPY app/service/package.json app/service/package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY --from=service /build/app/service/dist ./dist
COPY app/service/migrations ./migrations
# The fonts a PDF an Agent makes embeds (Noto Sans CJK SC and JP, SIL OFL 1.1, with their licence): read only by the worker that makes
# a PDF (src/attachments/making/pdf.ts finds them two levels above dist/attachments/making).
COPY app/service/assets ./assets
# Read at run time by the service (src/site-vendors.ts: ../../shared from dist/), as by the web client at its build.
COPY app/shared /app/shared
COPY --from=web /build/app/web/dist /app/web
COPY --from=admin /build/app/admin/dist /app/admin
# The unprivileged user ships with the official Node image. Local blob storage (when S3_* is not set)
# lives in /data/blobs: mount a volume there, or use S3.
RUN mkdir -p /data/blobs && chown -R node:node /data
USER node
EXPOSE 3000
# Node has fetch; the slim image has no curl. PORT is read at run time, so a changed PORT is honoured.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
# Migrations first (idempotent), then the server. `exec` makes node PID 1's replacement, so SIGTERM reaches it.
# With MIGRATION_DATABASE_URL (README, A smaller database account) the migrations run as the account that owns the database, and the
# server is started without that variable: DATABASE_ACCOUNT=small tells it which account to expect. Without it, nothing of this applies.
CMD ["sh", "-c", "node --enable-source-maps dist/cli.js migrate && exec env -u MIGRATION_DATABASE_URL ${MIGRATION_DATABASE_URL:+DATABASE_ACCOUNT=small} node --enable-source-maps dist/server.js"]
