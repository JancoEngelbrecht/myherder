# Linux image for the production-stack end-to-end test (Phase 26.T): what the deploy
# tarball ships (see .github/workflows/deploy.yml), run the way production runs it.
# Built from ./build, which scripts/prod-e2e.js fills (the repo's node_modules are
# Windows binaries). Node 24 like CI and the live server.
FROM node:24-slim
WORKDIR /app
COPY package.json package-lock.json knexfile.js app.js ./
RUN npm ci --omit=dev --ignore-scripts
COPY dist ./dist
COPY client/dist ./client/dist
COPY server/migrations ./server/migrations
COPY server/seeds/production ./server/seeds/production
