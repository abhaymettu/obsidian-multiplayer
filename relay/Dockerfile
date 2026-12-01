# obre1-relay: OBRE-1 blind relay. Build from relay/: docker build -t obre1-relay .
FROM rust:1-slim-bookworm AS build
WORKDIR /src
COPY Cargo.toml Cargo.lock ./
COPY src ./src
RUN cargo build --release --locked --bin obre1-relay && strip target/release/obre1-relay

FROM debian:bookworm-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends curl \
 && rm -rf /var/lib/apt/lists/* \
 && useradd --system --uid 10001 --user-group --home-dir /data --shell /usr/sbin/nologin relay \
 && mkdir -p /data && chown relay:relay /data && chmod 700 /data
COPY --from=build /src/target/release/obre1-relay /usr/local/bin/obre1-relay
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
# SQLite database, relay secret, checkpoints, blobs and nightly backups.
VOLUME /data
ENV PORT=8787
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS "http://127.0.0.1:${PORT}/v1/health" || exit 1
ENTRYPOINT ["/bin/sh", "/usr/local/bin/docker-entrypoint.sh"]
