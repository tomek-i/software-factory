# Question 1: the base image. Pinned, non-root, no secrets.
FROM node:22-bookworm-slim
ARG CLAUDE_VERSION=2.1.358
ARG PNPM_VERSION=12.11.2
RUN apt-get update \
  && apt-get install -y --no-install-recommends ca-certificates git ripgrep python3 procps \
  && rm -rf /var/lib/apt/lists/* \
  && npm install -g @anthropic-ai/claude-code@${CLAUDE_VERSION} \
  && corepack enable && corepack prepare pnpm@${PNPM_VERSION} --activate \
  && mkdir -p /work /home/node/.local && chown -R node:node /work /home/node
# claude refuses --dangerously-skip-permissions as root.
USER node
ENV DISABLE_AUTOUPDATER=1 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
WORKDIR /work
