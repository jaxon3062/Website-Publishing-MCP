FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS base
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*

FROM base AS dependencies
RUN npm install --global pnpm@10.24.0 --ignore-scripts
WORKDIR /app/portfolio-mcp
COPY package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts
WORKDIR /app/portfolio-website
COPY --from=website package.json pnpm-lock.yaml ./
RUN pnpm install --prod --frozen-lockfile --ignore-scripts

FROM base
WORKDIR /app/portfolio-mcp
COPY --from=dependencies /app/ /app/
COPY --from=website scripts/ /app/portfolio-website/scripts/
COPY --from=website src/lib/contract.ts /app/portfolio-website/src/lib/
COPY src/ src/
ARG HOST_UID=1000
ARG HOST_GID=1000
RUN install -d -m 700 -o "$HOST_UID" -g "$HOST_GID" /state
USER ${HOST_UID}:${HOST_GID}
ARG WEBSITE_REVISION
ENV WEBSITE_REVISION=$WEBSITE_REVISION
CMD ["node", "src/server.ts"]
