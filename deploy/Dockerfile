# The co-op relay. Built from the root of the repository: docker build -f deploy/Dockerfile -t coop-relay .
FROM node:24-alpine AS build
WORKDIR /src
COPY . .
RUN npm ci --ignore-scripts && npm run build

FROM node:24-alpine
COPY --from=build /src/packages/server/dist/coop-server.cjs /usr/local/bin/coop-server
RUN chmod 755 /usr/local/bin/coop-server && mkdir -m 700 /data && chown node:node /data
USER node
ENV COOP_DB=/data/server.db NODE_NO_WARNINGS=1
VOLUME /data
EXPOSE 7667
# The container is healthy only while the relay answers, so that Caddy can wait for it (#680).
# It asks where the environment puts the relay, and takes any certificate: it asks only whether the relay answers (#832).
HEALTHCHECK --interval=10s --timeout=3s --start-period=5s --retries=3 \
  CMD node -e "const { COOP_PORT: port, COOP_TLS_CERT: cert } = process.env; require(cert ? 'https' : 'http').get({ host: '127.0.0.1', port: Number(port) || 7667, path: '/health', rejectUnauthorized: false, signal: AbortSignal.timeout(2000) }, (r) => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"
# `docker exec <container> coop-server invite ...` works on the same database.
CMD ["coop-server", "--host", "0.0.0.0", "--invited-only"]
