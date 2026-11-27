FROM node:26-alpine AS build
COPY --from=ghcr.io/pnpm/pnpm:12-alpine /opt/pnpm /opt/pnpm
RUN for bin in pnpm pn pnpx pnx; do ln -s "/opt/pnpm/$bin" "/usr/local/bin/$bin"; done
WORKDIR /app
COPY package.json tsconfig.json pnpm-lock.yaml ./
RUN pnpm ci
COPY src ./src
COPY scripts ./scripts
# The build records the tag or branch and the commit; it reads them from the checkout's .git.
RUN apk add --no-cache git
RUN --mount=type=bind,target=/repo GIT_DIR=/repo/.git pnpm run build && pnpm prune --prod

FROM node:26-alpine
RUN apk add --no-cache openssl
WORKDIR /app
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
COPY package.json ./
COPY public ./public
# Inside a container the API must listen on all interfaces; limit exposure with the port mapping.
ENV API_HOST=0.0.0.0 TLS_CERT=/data/cert.pem TLS_KEY=/data/key.pem
VOLUME /data
EXPOSE 8443 8080
CMD ["node", "dist/index.js"]
