FROM node:22-alpine

WORKDIR /app

COPY server/package.json ./server/
COPY server/server.js server/ws-lite.js ./server/
COPY web ./web

ENV NODE_ENV=production
ENV PORT=3000
ENV DATA_DIR=/data
ENV WEB_DIR=/app/web

RUN mkdir -p /data/uploads

VOLUME ["/data"]
EXPOSE 3000

CMD ["node", "server/server.js"]
