# syntax=docker/dockerfile:1

# Builds for linux/amd64 and linux/arm64. The compiler always runs natively on the build
# machine and cross-compiles when the target differs, which is far faster than emulation:
#   docker buildx build --platform linux/amd64,linux/arm64 .
FROM --platform=$BUILDPLATFORM rust:1-bookworm AS build
ARG BUILDARCH
ARG TARGETARCH
WORKDIR /src

# Pick the Rust target, and a cross linker when building for the other architecture.
RUN set -eux; \
    case "$TARGETARCH" in \
      amd64) target=x86_64-unknown-linux-gnu; gcc=x86_64-linux-gnu-gcc; pkg=gcc-x86-64-linux-gnu ;; \
      arm64) target=aarch64-unknown-linux-gnu; gcc=aarch64-linux-gnu-gcc; pkg=gcc-aarch64-linux-gnu ;; \
      *) echo "unsupported architecture: $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    echo "$target" > /rust-target; \
    if [ "$BUILDARCH" != "$TARGETARCH" ]; then \
      apt-get update; apt-get install -y --no-install-recommends "$pkg" libc6-dev-"$TARGETARCH"-cross; \
      rm -rf /var/lib/apt/lists/*; \
      echo "$gcc" > /rust-linker; \
    fi; \
    rustup target add "$target"

# Build dependencies first so they are cached between source changes.
COPY Cargo.toml Cargo.lock ./
RUN set -eux; \
    target=$(cat /rust-target); \
    if [ -f /rust-linker ]; then \
      export "CARGO_TARGET_$(echo "$target" | tr 'a-z-' 'A-Z_')_LINKER=$(cat /rust-linker)"; \
    fi; \
    mkdir src && echo "fn main() {}" > src/main.rs; \
    cargo build --release --target "$target"; \
    rm -rf src

COPY src src
COPY web web
RUN set -eux; \
    target=$(cat /rust-target); \
    if [ -f /rust-linker ]; then \
      export "CARGO_TARGET_$(echo "$target" | tr 'a-z-' 'A-Z_')_LINKER=$(cat /rust-linker)"; \
    fi; \
    touch src/main.rs; \
    cargo build --release --target "$target"; \
    cp "target/$target/release/kinsizebaz" /kinsizebaz

# Distroless: no shell or package manager, but it has CA certificates and time-zone data,
# so TZ=Europe/London (for example) makes "daily at 03:00" mean local time.
FROM gcr.io/distroless/cc-debian12
COPY --from=build /kinsizebaz /usr/local/bin/kinsizebaz
# Mount the host filesystem (read-only) at /host. Only /host may be scanned.
# Pseudo filesystems under it (/host/proc, /host/sys, ...) are skipped automatically.
# Settings changed in the UI (rescan schedule, last scanned folder) and scan history live in /data:
# mount a host folder (or a volume) there to keep them when the container is replaced.
# KSB_HOST_ROOT: show and accept paths as they are on the host (/media, not /host/media).
ENV KSB_BIND=0.0.0.0:8080 \
    KSB_ROOTS=/host \
    KSB_HOST_ROOT=/host \
    KSB_CONFIG=/data/settings.json
VOLUME /data
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/kinsizebaz"]
