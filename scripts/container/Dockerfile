# The build context is the clean directory made by scripts/preview-package.mjs.
# Keep npm, the browser compiler and the Electron runtime out of the build input.
ARG NODE_IMAGE=node:24.24.0-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202
FROM ${NODE_IMAGE} AS dependencies
WORKDIR /build
COPY payload/package.json payload/package-lock.json ./
ARG NPM_REGISTRY=https://registry.npmjs.org/
RUN npm ci --registry="$NPM_REGISTRY" --ignore-scripts --omit=dev --no-audit --no-fund

FROM ${NODE_IMAGE}
WORKDIR /opt/dragonbot
ENV NODE_ENV=production DRAGONBOT_CONTAINER=1 DRAGONBOT_MASTER_KEY_FILE=/run/secrets/dragonbot.key
COPY --from=dependencies /build/node_modules ./node_modules
COPY payload/ ./
RUN mkdir -p /run/secrets /var/lib/dragonbot ./local && chown node:node /var/lib/dragonbot
USER node
STOPSIGNAL SIGTERM
ENTRYPOINT ["node","scripts/dragonbot.mjs"]
CMD ["start","--root","/var/lib/dragonbot"]
