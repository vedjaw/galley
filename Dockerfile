# syntax=docker/dockerfile:1
# Galley: collaborative LaTeX editor with a review-gated MCP endpoint.
# Builds on amd64 and arm64 (e.g. Oracle Cloud Ampere).

ARG NODE_IMAGE=node:24-trixie-slim

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --no-audit --no-fund
COPY web web
# Cap the bundler's Rust thread pools: on many-core hosts with a virtual-memory limit (ulimit -v),
# one thread per core can exhaust the address space.
RUN RAYON_NUM_THREADS=4 MALLOC_ARENA_MAX=2 npm run build

FROM ${NODE_IMAGE} AS server-deps
WORKDIR /app
COPY package.json package-lock.json ./
COPY server/package.json server/
COPY web/package.json web/
RUN npm ci --omit=dev --workspace server --include-workspace-root --no-audit --no-fund

FROM ${NODE_IMAGE}
# A TeX Live selection that covers most papers, theses and slides. Add more with
# --build-arg EXTRA_TEX_PACKAGES="texlive-fonts-extra texlive-lang-german" (texlive-full is ~5 GB).
ARG EXTRA_TEX_PACKAGES=""
# apt uses Debian's HTTPS mirrors because some networks block outgoing HTTP. The slim image has no CA
# certificates yet, so the first two steps skip TLS verification; apt still checks every package's
# signature against Debian's keyring.
RUN sed -i 's|http://deb.debian.org|https://deb.debian.org|g' /etc/apt/sources.list.d/debian.sources \
 && apt-get -o Acquire::https::Verify-Peer=false update \
 && apt-get -o Acquire::https::Verify-Peer=false install -y --no-install-recommends ca-certificates \
 && apt-get install -y --no-install-recommends \
      latexmk biber ghostscript lmodern cm-super \
      texlive-latex-base texlive-latex-recommended texlive-latex-extra \
      texlive-fonts-recommended texlive-science texlive-pictures texlive-publishers \
      texlive-bibtex-extra texlive-plain-generic texlive-xetex texlive-luatex \
      ${EXTRA_TEX_PACKAGES} \
 && rm -rf /var/lib/apt/lists/* \
 # Build LuaLaTeX's font database once, read-only, so isolated compiles don't each rebuild it.
 && (luaotfload-tool --update --force >/dev/null 2>&1 || true)

WORKDIR /app
COPY --from=server-deps /app/node_modules node_modules
COPY package.json ./
COPY server/package.json server/
COPY server/src server/src
COPY --from=build /app/web/dist web/dist

# The server runs as root only to start each compile as its own throwaway uid; compiles cannot
# read the app, its data or other projects.
RUN chmod -R go-rwx /app \
 && mkdir -p /data /var/lib/galley \
 && chmod 700 /data \
 # Compile users must be able to pass through (not list) this directory to reach their own run directory.
 && chmod 711 /var/lib/galley

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=3000 \
    DATA_DIR=/data \
    COMPILE_DIR=/var/lib/galley/compile
EXPOSE 3000
VOLUME ["/data"]
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s \
  CMD node -e "fetch('http://127.0.0.1:3000/healthz').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"
CMD ["node", "server/src/index.ts"]
