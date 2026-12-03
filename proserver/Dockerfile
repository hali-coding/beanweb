FROM node:24-trixie-slim

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund

COPY *.mjs ./
COPY auth ./auth
COPY migrations ./migrations

ENV PORT=8090
EXPOSE 8090

USER node

HEALTHCHECK --interval=15s --timeout=3s --start-period=30s CMD node -e "fetch('http://localhost:'+(process.env.PORT||8090)+'/api/pro/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs"]
