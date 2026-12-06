# syntax=docker/dockerfile:1
#
# Listen Together — multi-stage build (TDD §1.4, §16.2; plan task A10).
#
#   web     node   →  web/dist                     (runs on the build host)
#   server  rust   →  static musl binary           (cross-compiled on the build host)
#   binary  scratch → the bare binary, for release artifacts (--target binary)
#   runtime scratch → binary + CA bundle, non-root (default target)
#
# Multi-arch without emulation: the two build stages always run on
# $BUILDPLATFORM and cross-compile to $TARGETARCH with cargo-zigbuild, whose
# `zig cc` is the C compiler for bundled SQLite and any other C dependency.
# The final stages contain no RUN, so no QEMU is needed for either platform:
#
#   docker buildx build --platform linux/amd64,linux/arm64 -t listen-together .
#   docker buildx build --platform linux/amd64,linux/arm64 --target binary \
#       --output type=local,dest=out .        # out/linux_{amd64,arm64}/listen-together

ARG NODE_IMAGE=node:22-trixie-slim
ARG RUST_IMAGE=rust:1-trixie

# ---------------------------------------------------------------------------
# 1. Web client → web/dist (platform-independent, so built once on the host)
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${NODE_IMAGE} AS web
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN --mount=type=cache,target=/root/.npm,id=npm \
    npm ci --no-audit --no-fund
# fixtures/ is copied because web tests and tsconfig may reference it.
COPY fixtures/ /src/fixtures/
COPY web/ ./
RUN npm run build

# ---------------------------------------------------------------------------
# 2. Server → static musl binary
# ---------------------------------------------------------------------------
FROM --platform=$BUILDPLATFORM ${RUST_IMAGE} AS server

# Zig + cargo-zigbuild from PyPI: one pinned, reproducible install that works
# on amd64 and arm64 build hosts alike. Bump together.
ARG ZIG_VERSION=0.15.2
ARG CARGO_ZIGBUILD_VERSION=0.24.1
# Distro packages are build-only and float with the pinned base image.
# hadolint ignore=DL3008
RUN apt-get update \
 && apt-get install -y --no-install-recommends python3-venv ca-certificates \
 && rm -rf /var/lib/apt/lists/* \
 && python3 -m venv /opt/zigbuild \
 && /opt/zigbuild/bin/pip install --no-cache-dir \
        "ziglang==${ZIG_VERSION}" "cargo-zigbuild==${CARGO_ZIGBUILD_VERSION}"
# The venv's python3 must be first on PATH: cargo-zigbuild runs
# `python3 -m ziglang` when no `zig` binary is on PATH.
ENV PATH="/opt/zigbuild/bin:${PATH}"

WORKDIR /src
# Install exactly what rust-toolchain.toml asks for (channel, components and
# both musl targets). Cached until that file changes.
COPY rust-toolchain.toml ./
RUN rustup toolchain install && rustc --version

COPY . .
COPY --from=web /src/web/dist ./web/dist

# No database exists at image build time: sqlx macros read the committed
# .sqlx/ offline data (kept current by `cargo sqlx prepare --check` in CI).
ENV SQLX_OFFLINE=true \
    CARGO_TERM_COLOR=always

ARG TARGETARCH
RUN --mount=type=cache,target=/usr/local/cargo/registry,id=cargo-registry,sharing=locked \
    --mount=type=cache,target=/usr/local/cargo/git,id=cargo-git,sharing=locked \
    --mount=type=cache,target=/src/target,id=cargo-target-${TARGETARCH} \
    set -eu; \
    case "${TARGETARCH}" in \
      amd64) target=x86_64-unknown-linux-musl ;; \
      arm64) target=aarch64-unknown-linux-musl ;; \
      *) echo "unsupported TARGETARCH '${TARGETARCH}' (amd64 and arm64 only)" >&2; exit 1 ;; \
    esac; \
    cargo zigbuild --release --locked --target "${target}" -p listen-together; \
    # target/ is a cache mount, so copy the artifact out within this RUN.
    install -D -m 0755 "target/${target}/release/listen-together" /out/listen-together; \
    # Skeleton for the runtime image: /data owned by the runtime user, /tmp sticky.
    mkdir -p /out/data /out/tmp; \
    chmod 1777 /out/tmp

# ---------------------------------------------------------------------------
# 3. Bare binary — used by the release workflow (`--target binary`)
# ---------------------------------------------------------------------------
FROM scratch AS binary
COPY --from=server /out/listen-together /listen-together

# ---------------------------------------------------------------------------
# 4. Runtime image (default target)
# ---------------------------------------------------------------------------
FROM scratch AS runtime

LABEL org.opencontainers.image.title="Listen Together" \
      org.opencontainers.image.description="Listen to music together in perfect sync. Free, open source, self-hostable."

# CA bundle for outbound HTTPS (YouTube Data API, Last.fm, Navidrome/Jellyfin
# over TLS). scratch has none of its own.
COPY --from=server /etc/ssl/certs/ca-certificates.crt /etc/ssl/certs/ca-certificates.crt
COPY --from=server /out/tmp /tmp
COPY --from=server --chown=10001:10001 /out/data /data
COPY --from=server /out/listen-together /listen-together

# Optional keys are deliberately absent: missing keys degrade, never block
# startup (NFR-15.11 AC4). LIBRARY_PATH is set by docker-compose.yml when a
# library is mounted.
ENV PORT=3000 \
    DATABASE_URL=/data/listen-together.db \
    SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt

# Numeric, non-root. A named volume inherits /data's ownership from the image;
# a bind-mounted host directory must be writable by 10001 (see compose file).
USER 10001:10001
WORKDIR /data
VOLUME ["/data"]
EXPOSE 3000
ENTRYPOINT ["/listen-together"]
