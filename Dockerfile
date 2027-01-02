FROM node:22.22.2-slim AS build
# (TS 7 ships its tsc as a native binary without a musl variant, so the
# build stage can no longer be alpine.)

WORKDIR /app

COPY package*.json ./
# COPY docpouch-client-1.0.3.tgz ./
COPY tsconfig*.json ./
COPY vite.config.ts ./
RUN npm ci

COPY src ./src

RUN npm run build

# Production stage
FROM node:22.22.2-alpine

WORKDIR /app

# Copy built files from build stage
COPY --from=build /app/dist ./dist
COPY package*.json ./
#COPY docpouch-client-1.0.3.tgz ./

RUN npm ci --omit=dev
# su-exec drops privileges to the unprivileged user inside the entrypoint
# (Alpine's minimal alternative for gosu/setpriv).
RUN apk add --no-cache su-exec
# Create the runtime data dirs IN the image: docker seeds a *named volume*
# with the mount point's ownership only when the path exists in the image;
# for a missing path the volume comes up root-owned and the unprivileged
# node user then cannot write its NeDB files (EACCES crash loop).
RUN mkdir -p "/app/dist/db" /app/db /app/log /app/uploads

# #119: run as the unprivileged 'node' user (uid/gid 1000) instead of root.
# The container still *starts* as root so the entrypoint can fix the
# ownership of the mounted ./db / ./log dirs (created root-owned by the
# docker daemon on first 'docker compose up') and /app/uploads, then drops
# to uid/gid PUID/PGID (default 1000:1000) before exec'ing the server.
# Override PUID/PGID to make the mounted host directories owned by another
# user. Existing installations that previously ran the root-owned container
# (files created by root in ./db) are fixed automatically on start.
COPY docker/entrypoint.sh /entrypoint.sh
RUN chmod 0755 /entrypoint.sh
RUN chown -R node:node /app

EXPOSE 3030

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist/srv/main.js"]