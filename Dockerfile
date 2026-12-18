FROM node:24-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY server.js archive.js archive-worker.js audio-cache.js media-fetch.js auth.js scheduler.js office.js library.js branding.js ./
COPY admin ./admin
COPY public ./public
ENV PORT=3303 \
    DATA_DIR=/app/data
RUN mkdir -p /app/data /downloads && chown node:node /app/data /downloads
USER node
EXPOSE 3303
# 用 $PORT 而不是写死，改端口时健康检查不会失效
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3303}/api/health" || exit 1
CMD ["node", "server.js"]
