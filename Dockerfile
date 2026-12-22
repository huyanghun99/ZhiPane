FROM node:22-bookworm-slim AS base
WORKDIR /app
RUN corepack enable

FROM base AS deps
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/shared/package.json packages/shared/package.json
COPY packages/db/package.json packages/db/package.json
COPY packages/ai/package.json packages/ai/package.json
RUN pnpm install --frozen-lockfile

FROM deps AS build
COPY . .
RUN pnpm build

FROM base AS runner
ENV NODE_ENV=production
ENV PUBLIC_BASE_URL=https://localhost:39280
ENV WEB_ORIGINS=https://localhost:39280
ENV PORT=39280
ENV UPLOAD_DIR=/app/data/uploads
ENV BACKUP_DIR=/app/data/backups
WORKDIR /app
# Keep pnpm's symlink layout and all production dependencies intact.
COPY --from=build /app/package.json /app/pnpm-lock.yaml /app/pnpm-workspace.yaml /app/tsconfig.base.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/apps/server/package.json ./apps/server/package.json
COPY --from=build /app/apps/server/src ./apps/server/src
COPY --from=build /app/apps/server/tsconfig.json ./apps/server/tsconfig.json
COPY --from=build /app/apps/web/package.json ./apps/web/package.json
COPY --from=build /app/apps/web/dist ./apps/web/dist
COPY --from=build /app/packages/shared/package.json ./packages/shared/package.json
COPY --from=build /app/packages/shared/dist ./packages/shared/dist
COPY --from=build /app/packages/shared/tsconfig.json ./packages/shared/tsconfig.json
COPY --from=build /app/packages/db/package.json ./packages/db/package.json
COPY --from=build /app/packages/db/dist ./packages/db/dist
COPY --from=build /app/packages/db/tsconfig.json ./packages/db/tsconfig.json
COPY --from=build /app/packages/ai/package.json ./packages/ai/package.json
COPY --from=build /app/packages/ai/dist ./packages/ai/dist
COPY --from=build /app/packages/ai/tsconfig.json ./packages/ai/tsconfig.json
RUN mkdir -p /app/data/uploads /app/data/backups
EXPOSE 39280
# Local tsx from the locked dependency graph; no runtime npx download.
CMD ["pnpm", "--filter", "@zhipane/server", "start"]
