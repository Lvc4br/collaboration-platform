FROM node:22-bookworm-slim

WORKDIR /app

COPY . .

RUN npm install --omit=dev \
    && npm run validate \
    && chown -R node:node /app

ENV NODE_ENV=production \
    COLLABORATION_STORAGE=postgres \
    HOST=0.0.0.0 \
    PORT=4317 \
    NPM_CONFIG_CACHE=/tmp/npm-cache

USER node

EXPOSE 4317

HEALTHCHECK --interval=20s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:4317/health').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

CMD ["npm", "run", "start", "--workspace", "@collaboration-platform/server"]
