# Single multi-stage image for the whole CAGIS platform. ONE image runs any of the four services —
# API, web dashboard, MCP gateway, LLM gateway — selected by the container's command (see
# docker-compose.stack.yml). The gateways are dependency-free Node scripts, so they ride along in the
# same image with no extra install. Default command is the API (keeps the existing single-service use).
FROM node:22-alpine AS builder
WORKDIR /app

# Full source (host node_modules/dist/.next excluded via .dockerignore so we build fresh).
COPY . .

# Where the web app is served. DEFAULT = domain root (WEB_BASE_PATH empty), with the API at /api.
# The values are BAKED into the web build (Next.js basePath + NEXT_PUBLIC_API_URL are build-time), so the
# reverse proxy and the running container MUST use the same base path. Relative API URL → host-agnostic.
# To serve under a sub-path instead: --build-arg WEB_BASE_PATH=/cagis --build-arg WEB_API_URL=/cagis/api
ARG WEB_BASE_PATH=
ARG WEB_API_URL=/api

# Install every workspace (api + web) once, then build both.
RUN cd platform && npm install --no-audit --no-fund
RUN cd platform && npm run build -w @cagis/api
RUN cd platform && BASE_PATH="$WEB_BASE_PATH" NEXT_PUBLIC_API_URL="$WEB_API_URL" npm run build -w @cagis/web

# ---- Runtime image ----
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
# main.ts reads API_PORT (NOT PORT); default 4000, so set it explicitly for the API command.
ENV API_PORT=8091

# platform/ holds both builds (api/dist + web/.next) AND the hoisted node_modules; plugin/ + schema/
# are referenced at runtime; services/*.mjs (the gateways) live under platform/services.
COPY --from=builder /app/platform ./platform
COPY --from=builder /app/plugin ./plugin
COPY --from=builder /app/schema ./schema
COPY --from=builder /app/scripts ./scripts

# Prebuild the Node runtime bundle the endpoint installer downloads, so the API serves a
# VERSION-MATCHED `cagis-cli.tar.gz` at /downloads (install.sh fetches the runtime from your own
# host — the repo stays private; only this bundle is public). Byte-compatible with the `bundle` job in
# .github/workflows/release-binary.yml. Compiled no-Node binaries are intentionally NOT baked (they'd
# add ~300 MB and every Claude Code endpoint already has Node); drop them into /app/downloads to serve
# them too. (busybox tar + sha256sum ship in node:22-alpine.)
RUN mkdir -p /app/downloads \
 && tar -czf /app/downloads/cagis-cli.tar.gz -C /app/plugin hooks .claude-plugin \
 && (cd /app/downloads && sha256sum cagis-cli.tar.gz > cagis-cli.tar.gz.sha256)

# Build provenance baked into the image so GET /healthz reports exactly what's running — turns
# "did the new build actually roll out?" into one curl. Passed by docker-publish.yml
# (GIT_SHA=${{ github.sha }}); defaults keep local `docker build` working. Placed last so a new
# commit only rebuilds this tiny final layer, not the whole runtime image.
ARG GIT_SHA=dev
ARG BUILD_TIME=""
ENV GIT_SHA=$GIT_SHA
ENV BUILD_TIME=$BUILD_TIME

# API 8091 · web 8090 · MCP gateway 8092 · LLM gateway 8093 (compose maps what it needs).
EXPOSE 8091 8090 8092 8093
# DATABASE_URL / SESSION_SECRET / CAGIS_GATEWAY_SECRET are supplied at runtime (-e or compose env).
# Override `command:` to run the web/gateway services from this same image.
CMD ["node", "platform/apps/api/dist/main.js"]
