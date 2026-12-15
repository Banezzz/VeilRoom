FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends chromium ca-certificates fonts-liberation iproute2 && rm -rf /var/lib/apt/lists/*
WORKDIR /qa
RUN npm install --ignore-scripts --no-fund --no-audit playwright-core@1.66.0
COPY tests/media-lab/*.cjs ./
COPY .agents/skills/verify-veilroom/scripts/verify-calls.mjs ./sources.mjs
RUN node -e "const fs=require('node:fs'); fs.writeFileSync('/qa/devices',fs.readFileSync('sources.mjs','utf8').split('function syntheticDevices')[1].split('const click = (page, id)')[0].replace('super({ ...config, iceServers: [] });','super(config);'))"
