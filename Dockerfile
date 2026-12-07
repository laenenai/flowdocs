FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY packages/server/package.json packages/server/package.json
COPY packages/react/package.json packages/react/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci
COPY . .
RUN npm run build -w @lexical-collab/server

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY packages/server/package.json packages/server/package.json
COPY packages/react/package.json packages/react/package.json
COPY packages/mcp/package.json packages/mcp/package.json
COPY apps/web/package.json apps/web/package.json
RUN npm ci --omit=dev
COPY --from=build /app/packages/server/dist packages/server/dist
# Migrations are the deployment schema source of truth. Production runs
# `node packages/server/dist/migrate-cli.js up` (or sets AUTO_MIGRATE=true).
COPY --from=build /app/migrations migrations
# Non-root runtime: the official image already ships the `node` user
# (uid/gid 1000). Everything above was installed as root, so hand the whole
# app directory over before dropping privileges — the process also needs
# write access for the local asset directory in the dev/test stacks.
RUN chown -R node:node /app
USER node
# Fixed in-container ports: API (3000), collaboration WebSocket (1234), and
# the collaboration health listener (1235). Deployments that need distinct
# per-instance ports (the multi-instance compose stacks) publish them via
# host port mappings; the listeners stay on these defaults so the image
# healthcheck below always finds the API.
EXPOSE 3000 1234 1235
# Liveness only: /api/health never touches dependencies, so the container
# runtime can restart the process without dragging Postgres/Redis into the
# signal path. Readiness (/api/ready, /ws/ready) belongs to the ingress.
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- http://127.0.0.1:3000/api/health || exit 1
CMD ["node", "packages/server/dist/index.js"]
