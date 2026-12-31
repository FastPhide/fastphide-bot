FROM node:24-bookworm-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY bin ./bin
COPY src ./src
COPY personas ./personas
COPY config.example.json ./

RUN mkdir -p /app/data /app/downloads

ENV NODE_ENV=production
ENV HOST=0.0.0.0
ENV PORT=3789
ENV TZ=Asia/Shanghai

EXPOSE 3789

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 3789) + '/api/logs').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["node", "src/index.mjs"]
