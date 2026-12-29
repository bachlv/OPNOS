# Packages the prebuilt static x86_64-unknown-linux-musl opnsense-server binary + web/dist.
# Run `./scripts/build-release.sh` first, then:
#   docker build -f deploy/truenas/Dockerfile -t opnsense-os:latest .
FROM alpine:3.21

RUN apk add --no-cache ca-certificates tzdata \
    && mkdir -p /data /app/web/dist

WORKDIR /app

COPY target/x86_64-unknown-linux-musl/release/opnsense-server /app/opnsense-server
COPY web/dist /app/web/dist

ENV LISTEN_ADDR=0.0.0.0:8090 \
    DB_PATH=/data/opnsense-os.db \
    WEB_DIR=/app/web/dist \
    RUST_LOG=info

EXPOSE 8090
VOLUME ["/data"]

ENTRYPOINT ["/app/opnsense-server"]
