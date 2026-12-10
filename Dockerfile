# syntax=docker/dockerfile:1

# ---- 依赖 ----
FROM node:22-alpine AS deps
WORKDIR /app
# Tailwind 4 的 oxide 原生模块需要 libc6-compat
RUN apk add --no-cache libc6-compat
COPY package.json package-lock.json ./
RUN npm ci

# ---- 构建 ----
FROM node:22-alpine AS builder
WORKDIR /app
RUN apk add --no-cache libc6-compat
COPY --from=deps /app/node_modules ./node_modules
COPY . .
# 构建期不需要真实凭据，路由是动态的，不会在构建时调用外部服务
RUN npm run build

# ---- 运行 ----
FROM node:22-alpine AS runner
WORKDIR /app

ENV NODE_ENV=production \
    PORT=3000 \
    HOSTNAME=0.0.0.0

RUN addgroup -g 1001 -S nodejs && adduser -S nextjs -u 1001

# standalone 产物自带精简后的 node_modules 和 server.js
COPY --from=builder --chown=nextjs:nodejs /app/.next/standalone ./
COPY --from=builder --chown=nextjs:nodejs /app/.next/static ./.next/static
COPY --from=builder --chown=nextjs:nodejs /app/public ./public

# Next 会把 .env* 一起复制进 standalone 产物，里面是真实凭据。
# 运行时统一由 docker compose 的 env_file 注入，镜像里必须删干净。
RUN rm -f .env .env.* .env.*.local

USER nextjs
EXPOSE 3000

# 健康检查走首页，不触发任何外部调用
HEALTHCHECK --interval=30s --timeout=3s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
