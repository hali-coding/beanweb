# Mini CRM, the sample BeanWeb Pro app's service. Built by
# .github/workflows/proapps.yml and pushed to the registry by digest; the
# deployer runs it inside appsd with a read-only root filesystem, no
# capabilities and no mounts, so nothing here may write to disk.
FROM node:24-trixie-slim
ENV NODE_ENV=production
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY *.mjs ./
COPY migrations ./migrations
USER node
EXPOSE 8080
ENTRYPOINT ["node", "main.mjs"]
CMD ["serve"]
