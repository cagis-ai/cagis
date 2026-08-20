# Multi-stage Dockerfile for the CAGIS API.
FROM node:22-alpine AS builder
WORKDIR /app

# Full source (host node_modules/dist excluded via .dockerignore so we build fresh).
COPY . .

# Install the API workspace's dependencies and compile TypeScript -> platform/apps/api/dist.
RUN cd platform/apps/api && npm install --no-audit --no-fund && npm run build

# ---- Production image ----
FROM node:22-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
# main.ts reads API_PORT (NOT PORT); its default is 4000, so set it explicitly.
ENV API_PORT=8091

# The API's compiled output AND its installed dependencies both live under platform/ (the workspace
# root and the api member), so copying platform/ brings dist + node_modules. Node resolves modules by
# walking up from platform/apps/api/dist. plugin/ + schema/ are referenced at runtime.
COPY --from=builder /app/platform ./platform
COPY --from=builder /app/plugin ./plugin
COPY --from=builder /app/schema ./schema

EXPOSE 8091
# DATABASE_URL / SESSION_SECRET / CAGIS_GATEWAY_SECRET must be supplied at runtime (-e or an env file).
CMD ["node", "platform/apps/api/dist/main.js"]
