# Linux image for the push end-to-end test: production dependencies only, the
# compiled server (dist/) and the fake push service. Built from ./build, which
# scripts/push-e2e.js fills (the repo's own node_modules are Windows binaries).
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends openssl \
  && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY knexfile.js fakepush.js ./
COPY dist ./dist
