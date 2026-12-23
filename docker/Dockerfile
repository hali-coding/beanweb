# syntax=docker/dockerfile:1
#
# The public BeanWeb images, one file for both editions. The EDITION build arg
# picks everything: which web build, which packages, and the final stage.
#
#   docker build -f docker/Dockerfile -t beanweb .                          # desktop
#   docker build -f docker/Dockerfile --build-arg EDITION=pro -t beanweb-pro .
#
# desktop  nginx + the Coffee Shop.                        halicode/beanweb
# pro      the same, plus Postgres and proserver/, with    halicode/beanweb-pro
#          two default local accounts (docker/entrypoint.sh)
#
# Built and pushed by .github/workflows/release.yml, one matrix leg per
# edition and architecture (amd64, arm64). The build context is the repository
# root; docker/Dockerfile.dockerignore (BuildKit's per-Dockerfile ignore file)
# keeps the other images' trees out.

ARG EDITION=desktop
# false leaves BeanContainer, Pro's Linux shell, out of the image (docs/pro.md).
ARG WITH_BEANCONTAINER=true

# --- the web build and the packages it ships with -----------------------------
FROM node:24-alpine AS web
ARG EDITION
ARG WITH_BEANCONTAINER
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY . .
RUN set -eu; \
    case "$EDITION" in \
      desktop) npm run build; mv dist /out-www ;; \
      pro)     npm run build:pro; mv dist-pro /out-www ;; \
      *) echo "unknown EDITION: $EDITION" >&2; exit 1 ;; \
    esac
# Packages this edition can run on its own: no "editions" or one naming this
# edition (the rule isProOnly() in src/lib/packages/manifest.ts applies to the
# desktop), and no "backend" -- a Pro app's service needs the deployer, which
# a single container does not have.
RUN set -eu; \
    dirs="$(EDITION="$EDITION" node -e ' \
      const fs = require("fs"); \
      for (const d of fs.readdirSync("pkgs")) { \
        const f = `pkgs/${d}/manifest.json`; \
        if (!fs.existsSync(f)) continue; \
        const m = JSON.parse(fs.readFileSync(f, "utf8")); \
        const ok = !Array.isArray(m.editions) || m.editions.includes(process.env.EDITION); \
        if (ok && !m.backend) console.log(d); \
      }')"; \
    test -n "$dirs"; \
    node pkgs/build.mjs $dirs --dist /out-pkgs; \
    ls -l /out-pkgs

# --- server dependencies --------------------------------------------------------
FROM node:24-alpine AS coffeeshop
WORKDIR /app
COPY coffeeshop/package.json coffeeshop/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

FROM node:24-alpine AS proserver
ARG WITH_BEANCONTAINER
WORKDIR /app
COPY proserver/package.json proserver/package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund
COPY proserver/*.mjs ./
RUN case "$WITH_BEANCONTAINER" in \
      true) ;; \
      false) rm containers.mjs ;; \
      *) echo "WITH_BEANCONTAINER: expected true or false, got $WITH_BEANCONTAINER" >&2; exit 1 ;; \
    esac

# --- what both editions run: nginx in front, the Coffee Shop behind it ----------
FROM node:24-alpine AS runtime
ARG EDITION
ARG VERSION=dev
LABEL org.opencontainers.image.source="https://github.com/hali-coding/beanweb" \
      org.opencontainers.image.licenses="MIT" \
      org.opencontainers.image.version="${VERSION}"

RUN apk add --no-cache nginx tini && mkdir -p /etc/nginx/beanweb.d

COPY docker/nginx.conf /etc/nginx/beanweb.conf
COPY --chmod=0755 docker/entrypoint.sh /entrypoint.sh
COPY --from=web /out-www /srv/www
COPY --from=web /out-pkgs /pkgs
COPY --from=coffeeshop /app/node_modules /app/node_modules
COPY coffeeshop/package.json coffeeshop/index.mjs coffeeshop/server.mjs /app/

# No PORT here: both Node services read it, so the entrypoint sets it per
# process. Only nginx's 8080 is published.
ENV BEANWEB_EDITION=${EDITION} \
    PKG_DIR=/pkgs \
    SCAN_INTERVAL_MS=300000

EXPOSE 8080
ENTRYPOINT ["/sbin/tini", "--", "/entrypoint.sh"]

# --- desktop ----------------------------------------------------------------------
FROM runtime AS runtime-desktop
LABEL org.opencontainers.image.title="BeanWeb" \
      org.opencontainers.image.description="A browser-resident tribute to the BeOS R5 desktop"
USER node
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ && \
      wget -q -O /dev/null http://127.0.0.1:8080/api/coffeeshop/health || exit 1

# --- pro: the same, plus Postgres and the Pro server -------------------------------
FROM runtime AS runtime-pro
LABEL org.opencontainers.image.title="BeanWeb Pro" \
      org.opencontainers.image.description="BeanWeb Pro in one container: sign-in, users, groups and a roaming desktop"

RUN apk add --no-cache postgresql17 postgresql17-client \
 && mkdir -p /data && chown node:node /data

COPY --from=proserver /app /srv/proserver
COPY proserver/auth /srv/proserver/auth
COPY proserver/migrations /srv/proserver/migrations
COPY docker/pro/api.conf /etc/nginx/beanweb.d/api.conf
COPY --chmod=0755 docker/pro/beanweb-accounts /usr/local/bin/beanweb-accounts

# Everything here is a default for trying it on this machine; override any of
# it with -e. The two passwords are only used on the first start, when /data
# is empty (docker/entrypoint.sh). Postgres listens on loopback only, so trust
# authentication reaches nothing outside the container.
ENV PUBLIC_ORIGIN=http://localhost:8080 \
    DATABASE_URL=postgres://beanweb@127.0.0.1:5432/beanweb \
    AUTH_PROVIDERS=local \
    AUTH_LOCAL_KIND=local \
    ADMIN_GROUPS=beanweb-admins \
    BEANWEB_ADMIN_USER=admin \
    BEANWEB_ADMIN_PASSWORD=beanweb-admin \
    BEANWEB_GUEST_USER=guest \
    BEANWEB_GUEST_PASSWORD=beanweb-guest

# Every account, desktop and installed package, and the session secret.
VOLUME ["/data"]
USER node

# The first start runs initdb, the migrations and two password hashes before
# nginx is up, hence the longer start period.
HEALTHCHECK --interval=30s --timeout=3s --start-period=60s \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/ && \
      wget -q -O /dev/null http://127.0.0.1:8080/api/coffeeshop/health && \
      wget -q -O /dev/null http://127.0.0.1:8080/api/pro/health || exit 1

# --- the image ------------------------------------------------------------------------
FROM runtime-${EDITION}
