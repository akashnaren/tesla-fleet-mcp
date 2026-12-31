FROM node:22-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY scripts/prepare.mjs ./scripts/prepare.mjs
COPY tsconfig.json ./
COPY src ./src
RUN npm ci
RUN npm run build

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production
ENV MCP_TRANSPORT=http
ENV PORT=3000
ENV MCP_BIND_HOST=0.0.0.0
ENV TESLA_USAGE_FILE=/data/usage.json
RUN apk add --no-cache su-exec
COPY package.json package-lock.json ./
COPY scripts/prepare.mjs ./scripts/prepare.mjs
RUN npm ci --omit=dev
COPY --from=build /app/dist ./dist
COPY plugin.json mcp.json ./
COPY skills ./skills
COPY scripts/start-stdio.mjs ./scripts/start-stdio.mjs
COPY docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
COPY docker-import-tokens.sh /usr/local/bin/docker-import-tokens.sh
RUN chmod 755 /usr/local/bin/docker-entrypoint.sh /usr/local/bin/docker-import-tokens.sh \
  && mkdir -p /data \
  && chown node:node /data \
  && chmod 700 /data
USER node
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||'3000')+'/healthz').then((r)=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["node", "dist/cli.js"]
