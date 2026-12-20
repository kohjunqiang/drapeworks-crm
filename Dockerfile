# syntax=docker/dockerfile:1

FROM node:20-alpine AS deps
RUN apk add --no-cache libc6-compat
WORKDIR /app
COPY package.json package-lock.json* ./
RUN npm ci

FROM node:20-alpine AS builder
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY . .
ENV NEXT_TELEMETRY_DISABLED=1
ARG NEXT_PUBLIC_SUPABASE_URL
ARG NEXT_PUBLIC_SUPABASE_ANON_KEY
ARG NEXT_PUBLIC_SITE_URL
# Next.js salts every server-action ID with NEXT_SERVER_ACTIONS_ENCRYPTION_KEY
# and bakes the key into the build. Without one it makes a random key per
# build, so every deploy breaks the actions on pages that are already open.
# The key is derived from the existing ZOHO_TOKEN_ENCRYPTION_KEY secret (a
# Railway build-time variable), so no extra secret is needed; a
# NEXT_SERVER_ACTIONS_ENCRYPTION_KEY build arg overrides it. With neither (a
# local build) Next uses a random key. Rotating the Zoho key changes the action
# IDs once. Both stay builder-only and are exported to `npm run build` alone:
# the runner reads the key baked into the build and needs neither.
ARG NEXT_SERVER_ACTIONS_ENCRYPTION_KEY
ARG ZOHO_TOKEN_ENCRYPTION_KEY
ENV NEXT_PUBLIC_SUPABASE_URL=$NEXT_PUBLIC_SUPABASE_URL
ENV NEXT_PUBLIC_SUPABASE_ANON_KEY=$NEXT_PUBLIC_SUPABASE_ANON_KEY
ENV NEXT_PUBLIC_SITE_URL=$NEXT_PUBLIC_SITE_URL
RUN set -e; \
    if [ -z "$NEXT_SERVER_ACTIONS_ENCRYPTION_KEY" ] && [ -n "$ZOHO_TOKEN_ENCRYPTION_KEY" ]; then \
      NEXT_SERVER_ACTIONS_ENCRYPTION_KEY="$(ZOHO_TOKEN_ENCRYPTION_KEY="$ZOHO_TOKEN_ENCRYPTION_KEY" node -e "process.stdout.write(require('crypto').createHash('sha256').update('drapeworks:server-actions:v1:' + process.env.ZOHO_TOKEN_ENCRYPTION_KEY).digest('base64'))")"; \
    fi; \
    unset ZOHO_TOKEN_ENCRYPTION_KEY; \
    if [ -n "$NEXT_SERVER_ACTIONS_ENCRYPTION_KEY" ]; then \
      export NEXT_SERVER_ACTIONS_ENCRYPTION_KEY; \
    else \
      unset NEXT_SERVER_ACTIONS_ENCRYPTION_KEY; \
    fi; \
    npm run build

FROM node:20-alpine AS runner
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
RUN addgroup -g 1001 -S nodejs && adduser -S nextjs -u 1001
COPY --from=builder /app/public ./public
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
USER nextjs
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
EXPOSE 3000
CMD ["node", "server.js"]
