FROM node:22-bookworm-slim
WORKDIR /opt/veilroom
COPY media/package*.json ./media/
RUN cd media && npm ci --omit=dev --ignore-scripts --no-fund --no-audit && mkdir -p /var/lib/veilroom && chown node:node /var/lib/veilroom
COPY media/*.mjs ./media/
COPY shared/media-gateway.js ./shared/
USER node
CMD ["node", "media/origin.mjs"]
