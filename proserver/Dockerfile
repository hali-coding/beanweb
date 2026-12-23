# WITH_BEANCONTAINER=false leaves the Linux shell's code out (docs/pro.md). In a
# stage of its own, or the file would still be in one of the image's layers.
FROM node:24-trixie-slim AS source
ARG WITH_BEANCONTAINER=true
WORKDIR /app
COPY *.mjs ./
RUN case "$WITH_BEANCONTAINER" in \
      true) ;; \
      false) rm containers.mjs ;; \
      *) echo "WITH_BEANCONTAINER: expected true or false, got $WITH_BEANCONTAINER" >&2; exit 1 ;; \
    esac

FROM node:24-trixie-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY --from=source /app ./
COPY auth ./auth
COPY migrations ./migrations

ENV PORT=8090
EXPOSE 8090

USER node

HEALTHCHECK --interval=15s --timeout=3s --start-period=30s CMD node -e "fetch('http://localhost:'+(process.env.PORT||8090)+'/api/pro/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
