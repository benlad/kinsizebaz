# syntax=docker/dockerfile:1

FROM rust:1-bookworm AS build
WORKDIR /src
# Build dependencies first so they are cached between source changes.
COPY Cargo.toml Cargo.lock ./
RUN mkdir src && echo "fn main() {}" > src/main.rs && cargo build --release && rm -rf src
COPY src src
COPY web web
RUN touch src/main.rs && cargo build --release

FROM gcr.io/distroless/cc-debian12
COPY --from=build /src/target/release/kinsizebaz /usr/local/bin/kinsizebaz
# Mount the host filesystem (read-only) at /host. Only /host may be scanned.
# Pseudo filesystems under it (/host/proc, /host/sys, ...) are skipped automatically.
ENV KSB_BIND=0.0.0.0:8080 \
    KSB_ROOTS=/host
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/kinsizebaz"]
