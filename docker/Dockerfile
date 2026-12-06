# syntax=docker/dockerfile:1
#
# The public BeanWeb image: the desktop edition plus the Coffee Shop, so the
# store's Browse pane works on a machine with nothing else running. Built and
# pushed by .github/workflows/release.yml when a release is published.
#
#   docker build -f docker/Dockerfile -t beanweb .
#   docker run --rm -p 8080:8080 beanweb
#
# The build context is the repository root; docker/Dockerfile.dockerignore
# (BuildKit's per-Dockerfile ignore file) keeps the other images' trees out.

# --- the desktop build and the packages it ships with ------------------------
FROM node:24-alpine AS web
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN npm run build
# Only packages that run on the desktop edition: no "editions", or one naming
# "desktop" -- the inverse of isProOnly() in src/lib/packages/manifest.ts. A
# bare build would also pack the Pro CRM, with its placeholder image digest.
RUN set -eu; \
    dirs="$(node -e ' \
      const fs = require("fs"); \
      for (const d of fs.readdirSync("pkgs")) { \
        const f = `pkgs/${d}/manifest.json`; \
        if (!fs.existsSync(f)) continue; \
        const e = JSON.parse(fs.readFileSync(f, "utf8")).editions; \
        if (!Array.isArray(e) || e.includes("desktop")) console.log(d); \
      }')"; \
    test -n "$dirs"; \
    node pkgs/build.mjs $dirs --dist /out/pkgs; \
    ls -l /out/pkgs

# --- the Coffee Shop backend's dependencies -----------------------------------
FROM node:24-alpine AS coffeeshop
WORKDIR /app
COPY coffeeshop/package.json coffeeshop/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

# --- runtime: nginx in front, the Coffee Shop behind it ------------------------
FROM node:24-alpine
ARG VERSION=dev
LABEL org.opencontainers.image.title="BeanWeb" \
      org.opencontainers.image.description="A browser-resident tribute to the BeOS R5 desktop" \
      org.opencontainers.image.source="https://github.com/hali-coding/beanweb" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}"

RUN apk add --no-cache nginx tini

COPY docker/nginx.conf /etc/nginx/beanweb.conf
COPY --chmod=0755 docker/entrypoint.sh /entrypoint.sh
COPY --from=web /src/dist /srv/www
COPY --from=web /out/pkgs /pkgs
COPY --from=coffeeshop /app/node_modules /app/node_modules
COPY coffeeshop/package.json coffeeshop/index.mjs coffeeshop/server.mjs /app/

# The Coffee Shop listens on every interface; only nginx's 8080 is published.
ENV PORT=8081 \
    PKG_DIR=/pkgs \
    SCAN_INTERVAL_MS=300000

USER node
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ && \
      wget -q -O /dev/null http://127.0.0.1:8080/api/coffeeshop/health || exit 1

ENTRYPOINT ["/sbin/tini", "--", "/entrypoint.sh"]
