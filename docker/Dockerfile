# syntax=docker/dockerfile:1

FROM node:22-bookworm-slim AS base
ENV PNPM_HOME="/pnpm"
ENV COREPACK_HOME="/pnpm/corepack"
ENV PATH="$PNPM_HOME:$PATH"
RUN corepack enable && corepack prepare pnpm@10.14.0 --activate

FROM base AS deps
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml .npmrc ./
COPY packages/adapter-mock/package.json packages/adapter-mock/
COPY packages/adapter-openfn/package.json packages/adapter-openfn/
COPY packages/adapter-openspp/package.json packages/adapter-openspp/
COPY packages/admin/package.json packages/admin/
COPY packages/backend/package.json packages/backend/
COPY packages/datacollect/package.json packages/datacollect/
COPY packages/mobile/package.json packages/mobile/
COPY packages/web/package.json packages/web/
COPY website/package.json website/
RUN --mount=type=cache,id=pnpm,target=/pnpm/store pnpm install --frozen-lockfile

FROM deps AS core-build
COPY packages/datacollect packages/datacollect
RUN pnpm run build:datacollect

FROM core-build AS backend-build
COPY packages/adapter-openspp packages/adapter-openspp
COPY packages/adapter-openfn packages/adapter-openfn
COPY packages/adapter-mock packages/adapter-mock
COPY packages/backend packages/backend
RUN pnpm --filter @idpass/adapter-openspp --filter @idpass/adapter-openfn --filter @idpass/adapter-mock build
RUN pnpm run build:backend
RUN --mount=type=cache,id=pnpm,target=/pnpm/store \
  pnpm --filter @idpass/data-collect-backend deploy --prod --legacy /prod/backend \
  && cp packages/backend/openapi.yaml /prod/backend/openapi.yaml

FROM node:22-bookworm-slim AS backend
WORKDIR /app
# Own the app tree as the unprivileged built-in node user so the server can
# write generated public artifacts at runtime while running as non-root.
COPY --from=backend-build --chown=node:node /prod/backend .
# `WORKDIR /app` is created root-owned and `COPY --chown` only chowns the copied
# *contents*, not the /app directory itself — so the non-root `node` user cannot
# create new entries at the /app root. multer 2 eagerly `mkdir`s its upload
# destination (`/app/uploads`) when routes are constructed at startup, which
# would throw EACCES and crash-loop the server. Give `node` ownership of the
# workdir and pre-create the uploads directory.
RUN mkdir -p /app/uploads && chown node:node /app /app/uploads
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://localhost:3000/health').then(r => r.ok ? process.exit(0) : process.exit(1)).catch(() => process.exit(1))"
USER node
CMD ["node", "dist/index.js"]

FROM core-build AS admin-build
COPY packages/admin packages/admin
ARG VITE_API_URL
ENV VITE_API_URL=${VITE_API_URL}
RUN pnpm run build:admin

FROM nginx:alpine AS admin-ui
COPY docker/nginx-spa.conf /etc/nginx/conf.d/default.conf
COPY --from=admin-build /app/packages/admin/dist /usr/share/nginx/html
EXPOSE 80

FROM core-build AS web-build
COPY packages/web packages/web
ARG VITE_API_URL
ENV VITE_API_URL=${VITE_API_URL}
RUN pnpm run build:web

FROM nginx:alpine AS web-ui
COPY docker/nginx-spa.conf /etc/nginx/conf.d/default.conf
COPY --from=web-build /app/packages/web/dist /usr/share/nginx/html
EXPOSE 80
