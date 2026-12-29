FROM node:24-alpine

LABEL org.opencontainers.image.title="huyou-campus-search" \
      org.opencontainers.image.source="https://github.com/Momu02/huyou-campus-search"

ENV NODE_ENV=production APP_ENV=production HOST=0.0.0.0 PORT=4317
WORKDIR /app
COPY --chown=node:node package.json package-lock.json server.mjs ./
COPY --chown=node:node lib ./lib
COPY --chown=node:node public ./public
COPY --chown=node:node data/knowledge.json data/knowledge.example.json ./data/
USER node
EXPOSE 4317
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4317/api/health').then(async r=>{if(!r.ok||(await r.json()).ok!==true)process.exit(1)}).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
