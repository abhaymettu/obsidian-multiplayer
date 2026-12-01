# obmp-agent container (UNIFIED-SPEC 4.6). The key arrives by file mount only:
#   docker run --rm -i -v ~/.obmp/agents/<alias>.key:/run/secrets/obmp_key:ro ghcr.io/abhaymettu/obmp-agent mcp
# so `docker inspect` shows a path, never key text. Build from the repo root after `node packages/agent-peer/scripts/build.mjs`:
#   docker build -f packages/agent-peer/Dockerfile -t obmp-agent .
FROM node:22-alpine
RUN addgroup -S obmp && adduser -S -G obmp -h /home/obmp obmp
WORKDIR /app
RUN npm init -y >/dev/null && npm install --omit=dev --no-audit --no-fund loro-crdt@1.19.1 && npm cache clean --force
COPY packages/agent-peer/dist/obmp-agent.mjs /app/dist/obmp-agent.mjs
COPY packages/agent-peer/bin/obmp-agent.mjs packages/agent-peer/bin/guard.mjs /app/bin/
ENV NODE_ENV=production OBMP_HOME=/home/obmp/.obmp OBMP_KEY_FILE=/run/secrets/obmp_key
USER obmp
ENTRYPOINT ["node", "/app/bin/obmp-agent.mjs"]
CMD ["mcp"]
