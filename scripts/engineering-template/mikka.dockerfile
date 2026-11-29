FROM node:24-bookworm-slim@sha256:55fb5f5a527ea2c5c4a95f963e48ef90aa38c7b346054fdc8ee9957a2b55d205 AS node
FROM postgres:17@sha256:b8faeff7712663c2773a190181e1246e37e364b887611c04658c28b44e2408fe
COPY --from=node /usr/local/ /usr/local/
RUN --mount=type=secret,id=build_ca,mode=0444 \
    apt-get update \
    && apt-get install -y --no-install-recommends \
       bash build-essential ca-certificates chromium curl fonts-liberation git libasound2t64 \
       libgbm1 libgtk-3-0t64 libnss3 libxss1 openssh-client python3 ripgrep xauth xvfb \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 agent \
    && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash agent \
    && install -d -o agent -g agent /opt/mikka/engineering /home/agent/workspace \
    && if [ -r /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi \
    && npm install --global pnpm@10.34.3 --fetch-retries=0 \
    && npm cache clean --force
ENV HOME=/home/agent \
    CI=true \
    CHROME_BIN=/usr/bin/chromium \
    XDG_CACHE_HOME=/opt/mikka/engineering/cache
COPY --chmod=0755 scripts/engineering-template/template /usr/local/bin/mikka-template
ARG SOURCE_SHA
LABEL org.opencontainers.image.revision=$SOURCE_SHA
RUN --mount=type=bind,source=.,target=/inputs \
    --mount=type=secret,id=build_ca,mode=0444 \
    if [ -r /run/secrets/build_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/build_ca; fi \
    && install -d /opt/mikka/runtime/capture-tools \
    && node --use-env-proxy /inputs/packages/daemon/scripts/install-capture-tools.mjs \
    && ln -s /opt/mikka/runtime/capture-tools/*/ffmpeg /usr/local/bin/ffmpeg \
    && ln -s /opt/mikka/runtime/capture-tools/*/ffprobe /usr/local/bin/ffprobe \
    && scratch="$(mktemp -d)" \
    && cp -a /inputs/. "$scratch/" \
    && chown -R agent:agent "$scratch" \
    && runuser -u agent -- env ELECTRON_GET_USE_PROXY=1 sh -c 'cd "$1" && mikka-template warm "$2"' sh "$scratch" "$SOURCE_SHA" \
    && rm -rf "$scratch" /home/agent/.local /home/agent/.npm
USER agent
WORKDIR /home/agent/workspace
ENTRYPOINT []
CMD ["bash"]
