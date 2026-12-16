FROM node:24-slim AS builder

ENV PNPM_HOME="/pnpm" \
    PATH="/pnpm:$PATH" \
    NEXT_TELEMETRY_DISABLED=1 \
    NEXT_OUTPUT_STANDALONE=1

RUN corepack enable && corepack prepare pnpm@12.21.0 --activate

WORKDIR /repo

COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json turbo.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/demo/package.json ./apps/demo/
COPY apps/extension/package.json ./apps/extension/
COPY apps/web/package.json apps/web/tsconfig.json apps/web/next.config.ts apps/web/postcss.config.mjs ./apps/web/

RUN pnpm install --frozen-lockfile --filter @manglify/web...

COPY packages/shared ./packages/shared
COPY contracts ./contracts
COPY apps/web/src ./apps/web/src
COPY apps/web/public ./apps/web/public

RUN pnpm --filter @manglify/shared build && pnpm --filter @manglify/web build

FROM node:24-slim AS runner

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000

WORKDIR /app

RUN groupadd --gid 10001 manglify \
    && useradd --uid 10001 --gid 10001 --create-home --shell /usr/sbin/nologin manglify

COPY --from=builder --chown=manglify:manglify /repo/apps/web/.next/standalone ./
COPY --from=builder --chown=manglify:manglify /repo/apps/web/.next/static ./apps/web/.next/static

COPY --from=builder --chown=manglify:manglify /repo/apps/web/public ./apps/web/public

USER manglify

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

CMD ["node", "apps/web/server.js"]
