# Multi-stage Dockerfile for CAGIS platform
FROM node:22-alpine AS builder

WORKDIR /app

# Copy root and workspace package files
COPY package*.json ./
COPY platform/package*.json ./platform/
COPY platform/apps/api/package*.json ./platform/apps/api/
COPY platform/apps/web/package*.json ./platform/apps/web/

# Copy full application source code
COPY . .

# Install dependencies and build API & Web components
RUN npm install || true
RUN cd platform/apps/api && npm install --no-audit --no-fund && npm run build

# Production image stage
FROM node:22-alpine AS runner

WORKDIR /app

ENV NODE_ENV=production
ENV PORT=8091

# Copy workspace assets and built artifacts
COPY package*.json ./
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/platform ./platform
COPY --from=builder /app/plugin ./plugin
COPY --from=builder /app/schema ./schema
COPY --from=builder /app/scripts ./scripts

EXPOSE 8091 8090

# Default entry point: start NestJS API
CMD ["node", "platform/apps/api/dist/main.js"]
