# Packages the prebuilt static x86_64-unknown-linux-musl opnos-server binary + web/dist.
# Run `./scripts/build-release.sh` first, then:
#   docker build -f deploy/truenas/Dockerfile -t opnos:latest .
FROM alpine:3.21

RUN apk add --no-cache ca-certificates tzdata \
    && mkdir -p /data /app/web/dist

WORKDIR /app

COPY target/x86_64-unknown-linux-musl/release/opnos-server /app/opnos-server
COPY web/dist /app/web/dist

RUN ln -s opnos-server /app/opnsense-server

ENV LISTEN_ADDR=0.0.0.0:8090 \
    WEB_DIR=/app/web/dist \
    RUST_LOG=info

EXPOSE 8090
VOLUME ["/data"]

ENTRYPOINT ["/app/opnos-server"]
