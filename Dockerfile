FROM node:24-bookworm-slim

ENV NODE_ENV=production \
    DATA_DIR=/config \
    PORT=8080 \
    HOST=0.0.0.0

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates ffmpeg gosu \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY package.json ./
COPY src ./src
COPY docker-entrypoint.sh /usr/local/bin/vaultsweep-entrypoint
RUN chmod 0755 /usr/local/bin/vaultsweep-entrypoint

RUN mkdir -p /config \
    && chown 1000:1000 /config

EXPOSE 8080
VOLUME ["/config"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8080) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

ENTRYPOINT ["/usr/local/bin/vaultsweep-entrypoint"]
