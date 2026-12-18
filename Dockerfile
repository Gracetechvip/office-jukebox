FROM node:24-alpine
RUN apk add --no-cache ffmpeg
WORKDIR /app
COPY server.js ./
COPY src ./src
COPY admin ./admin
COPY public ./public
# NAS uploads can carry owner-only permissions. Normalize only image assets,
# not mounted data, credentials or music. Runtime UID/GID may be overridden.
RUN chmod 755 /app && chmod 644 /app/server.js \
    && find /app/src /app/admin /app/public -type d -exec chmod 755 {} + \
    && find /app/src /app/admin /app/public -type f -exec chmod 644 {} +
ENV PORT=3303 \
    DATA_DIR=/app/data
RUN mkdir -p /app/data /downloads && chown node:node /app/data /downloads
USER node
EXPOSE 3303
# 用 $PORT 而不是写死，改端口时健康检查不会失效
HEALTHCHECK --interval=30s --timeout=3s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3303}/api/health" || exit 1
CMD ["node", "server.js"]
