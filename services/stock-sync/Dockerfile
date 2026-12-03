FROM node:22.23.5-alpine AS base
WORKDIR /app
COPY package.json package-lock.json ./

FROM base AS build
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Dev target: runs TypeScript straight from the bind-mounted src with --watch.
FROM base AS dev
RUN npm ci
COPY tsconfig.json tsconfig.build.json ./
COPY src ./src
ENV NODE_ENV=development
EXPOSE 8080
CMD ["npm", "run", "dev"]

FROM node:22.23.5-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production
RUN addgroup -S app && adduser -S -G app app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER app
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://localhost:8080/healthz || exit 1
CMD ["node", "dist/index.js"]
