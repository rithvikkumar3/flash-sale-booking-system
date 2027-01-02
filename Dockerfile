FROM node:24-alpine AS builder

WORKDIR /app

COPY package.json package-lock.json* ./
RUN npm ci

COPY web/package.json web/package-lock.json* ./web/
RUN npm install --prefix web

COPY tsconfig.json tsconfig.build.json prisma.config.ts ./
COPY config ./config
COPY db ./db
COPY http ./http
COPY providers ./providers
COPY services ./services
COPY worker ./worker
COPY web ./web
COPY index.ts ./

# Generate Prisma client (dummy URL only needed by prisma.config.ts schema evaluation)
RUN DATABASE_URL="postgresql://postgres:postgres@localhost:5432/flashsale" npx prisma generate
RUN npm run build && npm run web:build

FROM node:24-alpine AS runner

WORKDIR /app
ENV NODE_ENV=production

COPY package.json package-lock.json* ./
RUN npm ci --omit=dev && npm cache clean --force

COPY --from=builder /app/dist ./dist
COPY --from=builder /app/web/dist ./web/dist
COPY --from=builder /app/db/prisma ./db/prisma
COPY --from=builder /app/db/generated ./db/generated
COPY --from=builder /app/prisma.config.ts ./prisma.config.ts

RUN chown -R node:node /app
USER node

EXPOSE 3000
CMD ["node", "dist/index.js"]
