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
# `docker exec <container> coop-server invite ...` works on the same database.
CMD ["coop-server", "--host", "0.0.0.0", "--invited-only"]
