# portfolio-platform — Node.js 24、外部依存なし
FROM node:24-alpine

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    DATA_DIR=/data

WORKDIR /app

# 外部依存はないため npm install は不要。package.json はメタ情報として同梱する
COPY package.json ./
COPY src/ ./src/
COPY public/ ./public/

# 永続データ（SQLite DB と media/）置き場。非rootユーザー（node）で書き込めるようにする
RUN mkdir -p /data && chown -R node:node /data /app
VOLUME ["/data"]

USER node
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${PORT}/healthz" || exit 1

CMD ["node", "src/server.mjs"]
