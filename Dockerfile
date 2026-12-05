# Bun is the only runtime this app needs: Bun.serve, bun:sqlite and Bun.password.
# Render has no Bun runtime, so the app ships as a container instead.
# Pinned to the version it was written and tested against.
FROM oven/bun:1.4.2

WORKDIR /app

# Render's proxy reaches the container on its private network, not on localhost,
# and Render chooses PORT. The server reads both from the environment.
ENV HOST=0.0.0.0 \
    PORT=8787 \
    NODE_ENV=production

# No node_modules and no build step: Bun runs the TypeScript as it is.
COPY package.json ./
COPY src ./src
COPY public ./public

# The SQLite database and the HMAC signing key live here. Render mounts a disk
# at this path so both survive a deploy.
RUN mkdir -p /app/data
VOLUME ["/app/data"]

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=4s --start-period=10s --retries=3 \
  CMD bun -e "fetch('http://127.0.0.1:' + (process.env.PORT || 8787) + '/healthz').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"

# Render sends SIGTERM on a deploy; the server closes the socket and the database.
STOPSIGNAL SIGTERM

CMD ["bun", "run", "src/server.ts"]
