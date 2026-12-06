# BeanWeb Pro's app deployer. Unprivileged, no ports: it talks TLS to appsd
# (the Docker-in-Docker daemon beside it) and to the Pro database, and holds
# no access to the host's Docker. pg_dump is here for the snapshot taken
# before every migration.
FROM node:24-trixie-slim
RUN apt-get update \
 && apt-get install -y --no-install-recommends postgresql-client-17 \
 && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY *.mjs ./
# Owned by node so the named volume mounted here inherits a writable owner.
RUN mkdir -p /backups && chown node:node /backups
USER node
CMD ["node", "main.mjs"]
