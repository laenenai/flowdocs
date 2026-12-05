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
EXPOSE 3000 1234
CMD ["node", "packages/server/dist/index.js"]
