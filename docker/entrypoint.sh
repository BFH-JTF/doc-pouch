#!/bin/sh
set -eu

# File ownership for the mounted data dirs. Defaults to the node user's
# ids; override with PUID/PGID to match the host user (e.g. `id -u`).
PUID="${PUID:-1000}"
PGID="${PGID:-1000}"

# Started with 'docker run --user x:y': the calling user owns the mounts,
# nothing to fix, exec the server directly.
if [ "$(id -u)" != "0" ]; then
    exec "$@"
fi

# Bind mounts may have been seeded root-owned by the docker daemon
# (e.g. ./db and ./log created by 'docker compose up' as root). Fix the
# ownership when it differs; the comparison keeps repeated starts cheap.
# /app/uploads holds temporary imports, written by the running user too.
for dir in /app/db /app/log /app/uploads; do
    if [ -d "$dir" ] && [ "$(stat -c '%u:%g' "$dir")" != "$PUID:$PGID" ]; then
        chown -R "$PUID:$PGID" "$dir"
    fi
done

# su-exec accepts numeric "uid:gid", so no /etc/passwd entry is needed
# (the server never calls os.userInfo()/homedir()).
exec su-exec "$PUID:$PGID" "$@"
