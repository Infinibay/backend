# Infinibay backend — multi-stage image.
#
#   target: dev   Hot-reload development. No source is baked in; the lxd dev
#                 stack bind-mounts this repo (and the infinization sibling) and
#                 runs the hot-reload entrypoint. This is what `lxd` builds today.
#                   build.context = this repo, target = dev   (see ../lxd)
#
#   target: prod  Compiled image (mirrors the LXD production run: tsc + tsc-alias
#                 build → node dist/index.js). Because the backend
#                 depends on @infinibay/infinization through "file:../infinization",
#                 the prod target must be built from the MONOREPO ROOT so the
#                 sibling is in the build context:
#                   docker build -f backend/Dockerfile --target prod -t infinibay/backend .
#
# The compose wiring, entrypoints, env and KVM override live in the lxd repo —
# this Dockerfile only defines how to BUILD the backend image.

# ── virglrenderer-builder: upstream 1.3.0 without pre-fork ICD preload ──────
# Debian's packaged virglrenderer (1.1.0-2) calls vkEnumerateInstanceExtensionProperties()
# in the parent virgl_render_server before fork()ing workers without exec(). On
# proprietary NVIDIA drivers, inherited RM device fds break after the first child
# creates a VkDevice (child 2-3 fail vkCreateDevice with -3; child 4+ fail
# vkCreateInstance with -3 -> -9). Upstream 1.3.0 adds -Dvulkan-preload=false
# (default) + -Dvulkan-dload=true so each forked worker loads libvulkan/ICD
# lazily with its own fresh device fds, preserving full per-context process
# isolation (multi-vendor safe for NVIDIA/AMD/Intel) and newer Vulkan 1.4.334
# Venus protocol support.
FROM debian:trixie-slim AS virglrenderer-builder
ARG VIRGLRENDERER_VERSION=1.3.0
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      build-essential ca-certificates curl bzip2 meson ninja-build pkgconf \
      python3 python3-yaml python3-setuptools dpkg-dev \
      libdrm-dev libegl-dev libepoxy-dev libgbm-dev libva-dev libvulkan-dev \
    && rm -rf /var/lib/apt/lists/*
RUN MULTIARCH="$(dpkg-architecture -qDEB_HOST_MULTIARCH)" \
    && curl -fsSL --connect-timeout 15 --max-time 60 --retry 3 --retry-all-errors "https://gitlab.freedesktop.org/virgl/virglrenderer/-/archive/${VIRGLRENDERER_VERSION}/virglrenderer-${VIRGLRENDERER_VERSION}.tar.bz2" \
         -o /tmp/virglrenderer.tar.bz2 \
    && tar -xjf /tmp/virglrenderer.tar.bz2 -C /tmp \
    && cd "/tmp/virglrenderer-${VIRGLRENDERER_VERSION}" \
    && meson setup build \
         --prefix=/usr \
         --libdir="lib/${MULTIARCH}" \
         --libexecdir=libexec \
         --buildtype=release \
         -Dvenus=true \
         -Drender-server-worker=process \
         -Dvulkan-preload=false \
         -Dvulkan-dload=true \
    && ninja -C build \
    && DESTDIR=/tmp/virgl-out ninja -C build install \
    && rm -rf /tmp/virgl-out/usr/include "/tmp/virgl-out/usr/lib/${MULTIARCH}/pkgconfig" \
    && rm -rf /tmp/virglrenderer.tar.bz2 "/tmp/virglrenderer-${VIRGLRENDERER_VERSION}"

# ── base: Debian + Node 22 + the host hypervisor toolchain ───────────────────
# node:22-trixie (Debian, non-slim) already ships build-essential / python3 /
# git, needed to compile the native addons (bcrypt, ref-napi, ssh2). The qemu /
# nftables / swtpm tools are inert on macOS (no /dev/kvm) but let the SAME image
# run the full VM path on a Linux KVM host.
FROM docker.io/library/node:24-trixie AS base
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends \
      qemu-system-x86 qemu-system-gui qemu-system-modules-opengl qemu-system-modules-spice libvirglrenderer1 libegl1 libgles2 ovmf \
      qemu-utils nftables iproute2 wireguard-tools dnsmasq kmod \
      swtpm swtpm-tools ethtool numactl genisoimage xorriso procps \
      7zip \
      postgresql-client curl ca-certificates bash \
    && rm -rf /var/lib/apt/lists/*
RUN rm -f /usr/lib/*/libvirglrenderer.so.1*
COPY --from=virglrenderer-builder /tmp/virgl-out/usr/lib /usr/lib
COPY --from=virglrenderer-builder /tmp/virgl-out/usr/libexec/virgl_render_server /usr/libexec/virgl_render_server
RUN ldconfig
WORKDIR /workspace/backend

# ── dev: environment only; source + infinization are mounted at runtime ──────
# nodemon drives the restart loop; ts-node itself is the project's own pinned
# version (resolved from node_modules via nodemon's PATH shim).
FROM base AS dev
RUN npm install -g nodemon@3
# Real command comes from the lxd compose stack (docker/entrypoint-backend.sh).
CMD ["bash", "-lc", "echo 'Run via the lxd dev stack (see ../lxd)'; sleep infinity"]

# ── prod: compiled image. Build from the monorepo root (see header). ─────────
FROM base AS prod
# Both paths are relative to the MONOREPO ROOT build context.
COPY infinization /workspace/infinization
COPY backend /workspace/backend
# infinization must be built first (backend imports its compiled dist/index.js).
WORKDIR /workspace/infinization
RUN npm install --minimum-release-age=0 --no-audit --no-fund && npm run build
WORKDIR /workspace/backend
RUN npm install --minimum-release-age=0 --no-audit --no-fund \
    && npx prisma generate \
    && npm run build
ENV NODE_ENV=production
ENV PORT=4000
EXPOSE 4000
# Migrations + seed are an operational step (run `npx prisma migrate deploy`
# against a reachable DB before/at deploy), not baked into the image.
CMD ["npm", "run", "start:prod"]
