FROM node:22-alpine AS builder
WORKDIR /app
COPY package.json package-lock.json tsconfig.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src ./src
COPY ui ./ui
COPY scripts/build.mjs ./scripts/build.mjs
RUN npm run build

# The default build never contacts FuseBase.
ARG FETCH_GUIDES=0
RUN mkdir -p .cache/guides && if [ "$FETCH_GUIDES" = "1" ]; then node dist/scrape-guides.js; fi

FROM node:22-alpine AS runtime
LABEL org.opencontainers.image.title="FuseBase MCP Server" \
      org.opencontainers.image.description="MCP server for FuseBase workspaces, databases, portals and automations" \
      org.opencontainers.image.source="https://github.com/ryan-haver/fusebase-mcp" \
      org.opencontainers.image.licenses="MIT"
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund \
    && mkdir -p /app/data && chown node:node /app/data
COPY --from=builder /app/dist ./dist
COPY --from=builder --chown=node:node /app/.cache/guides ./.cache/guides
COPY README.md LICENSE CHANGELOG.md SECURITY.md ./
COPY assets/readme.svg ./assets/
COPY docs/TOOLS.md docs/MCP-V2.md docs/OPERATIONS.md docs/BUNDLES.md docs/CONTENT.md docs/TOKEN-ROUTES.md ./docs/
VOLUME ["/app/data"]
EXPOSE 3000
USER node
# Check the shipped entry point and both app assets with the final runtime permissions.
RUN node dist/index.js --version && test -r dist/tool-explorer.html && test -r dist/results.html
ENTRYPOINT ["node", "dist/index.js"]
