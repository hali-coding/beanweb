# BeanContainer's broker. Unprivileged, no published port: only proserver
# reaches it, and it talks TLS to shellsd. image/ goes in because the broker
# builds the users' image inside shellsd itself (image.mjs).
FROM node:24-trixie-slim
ENV NODE_ENV=production PORT=8096
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --no-audit --no-fund && npm cache clean --force
COPY *.mjs ./
COPY image ./image
# The volume mounted here takes its owner from this folder.
RUN mkdir /state && chown node:node /state
USER node
EXPOSE 8096
HEALTHCHECK --interval=15s --timeout=3s --start-period=30s CMD node -e "fetch('http://localhost:'+process.env.PORT+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "main.mjs"]
