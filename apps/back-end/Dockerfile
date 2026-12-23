# syntax=docker/dockerfile:1@sha256:4edf897a3ffa55b89f906fc8cc78afdb3f1834cc9c7083565e611a8a7d5fe99e

# Built from the REPOSITORY ROOT, not from this directory: the workspace
# lockfile and `packages/shared` live there. Coolify: Build Pack `Dockerfile`,
# Base Directory `/`, Dockerfile Location `/apps/back-end/Dockerfile`.
#
# The image tag is the second home of the Bun pin. `scripts/require-bun.mjs`
# refuses an image whose Bun is older than `packageManager`, and `server.ts`
# logs when it is newer, so a forgotten bump here fails the build or shows in
# the boot log rather than passing silently.
FROM oven/bun:1.5.0@sha256:01967713f1169462f5d7a800801b3371a1061262bb44b9425a9049cee5d8eed8 AS manifests
WORKDIR /app
# The install guard would otherwise try to repair the toolchain over the
# network; inside a build the image IS the toolchain.
ENV BUN_GUARD_NO_AUTO_INSTALL=1
COPY package.json bun.lock bunfig.toml tsconfig.base.json ./
COPY scripts/require-bun.mjs scripts/
# Bun validates every `patchedDependencies` file even when the patched package
# belongs to a workspace the `--filter` below leaves out.
COPY patches patches
COPY apps/back-end/package.json apps/back-end/
COPY apps/front-end/package.json apps/front-end/
COPY packages/shared/package.json packages/shared/

# Development dependencies too: the typecheck includes tests and tooling that
# import them.
#
# `--filter` runs the selected workspaces' lifecycle scripts and NOT the root's,
# so the Bun guard reaches this build through `apps/back-end/package.json`'s
# own `preinstall`, and the root `prepare` (lefthook, no git here) never runs.
FROM manifests AS verify
RUN bun install --frozen-lockfile --filter @app/back-end --filter @app/shared
COPY packages/shared packages/shared
COPY apps/back-end apps/back-end
WORKDIR /app/apps/back-end
RUN bun run build
# Machine code and the shared-runtime probe must match the runtime stage.
ARG API_COMPILER=aot
RUN case "$(uname -m)" in \
      x86_64) arch=x64 ;; \
      aarch64) arch=arm64 ;; \
      *) echo "no compile target for $(uname -m)" >&2; exit 1 ;; \
    esac \
  && case "$API_COMPILER" in \
       aot) set -- --aot ;; \
       bytecode) set -- ;; \
       *) echo "unknown API_COMPILER: $API_COMPILER" >&2; exit 1 ;; \
     esac \
  && bun --no-env-file scripts/build-binary.ts --target="bun-linux-$arch" --outfile=/compiled/api "$@" \
  && bun compile scripts/healthcheck.ts --no-compile-runtime \
       --disallow-code-generation-from-strings=strict --outfile=/compiled/healthcheck.aot
# The executable boots here in production posture before the image exists, so
# one that cannot start on Linux fails the build and the running release stays.
# Throwaway values; PostgreSQL is deliberately unreachable (`scripts/smoke.ts`).
RUN key() { bun -e 'console.log(crypto.getRandomValues(Buffer.alloc(32)).toString("base64url"))'; } \
  && keyring() { printf '{"smoke":{"generation":1,"secret":"%s"}}' "$(key)"; } \
  && mkdir -p /tmp/smoke-sqlite \
  && env NODE_ENV=production \
    PUBLIC_URL=http://localhost:3000 \
    DATABASE_URL=postgres://smoke:smoke@127.0.0.1:1/smoke \
    SQLITE_DIR=/tmp/smoke-sqlite \
    NEXT_PUBLIC_ENABLED_OTP_CHANNELS=email \
    SMTP_USER=smoke@example.invalid \
    SMTP_PASS=smoke \
    TURNSTILE_SECRET_KEY=smoke \
    BETTER_AUTH_SECRET="$(key)" \
    PASSWORD_PEPPER_ACTIVE_ID=smoke \
    PASSWORD_PEPPER_KEYRING="$(keyring)" \
    OTP_HMAC_ACTIVE_ID=smoke \
    OTP_HMAC_KEYRING="$(keyring)" \
    R2_ACCOUNT_ID=smoke \
    R2_ACCESS_KEY_ID=smoke \
    R2_SECRET_ACCESS_KEY=smoke \
    R2_PUBLIC_BUCKET=smoke-public \
    R2_PRIVATE_BUCKET=smoke-private \
    R2_PUBLIC_URL=https://media.example.invalid \
    SMOKE_SERVER_BINARY=/compiled/api \
    bun run smoke \
  && rm -rf /tmp/smoke-sqlite

FROM manifests AS runtime
# Coolify's HTTP health check runs `curl -f` (with a `wget` fallback) INSIDE the
# container; a slim base image is not guaranteed to carry either, and a
# container whose check can never pass restart-loops with nothing in its logs.
RUN apt-get update \
  && apt-get install -y --no-install-recommends curl \
  && rm -rf /var/lib/apt/lists/*
RUN bun install --frozen-lockfile --production --filter @app/back-end --filter @app/shared
COPY packages/shared packages/shared
COPY apps/back-end apps/back-end
# The server runs from this executable. The sources and production
# dependencies above stay for the operator scripts run inside the container:
# `db:migrate`, `create-admin` and the preflights.
COPY --from=verify /compiled/api /app/bin/api
COPY --from=verify /compiled/healthcheck.aot /app/bin/healthcheck.aot
# `SQLITE_DIR` as `reports/coolify-deployment.md` §4 sets it; the two must
# agree. A new named volume inherits this owner and mode; one created while the
# process ran as root needs the one-time `chown` described there.
RUN install -d -o bun -g bun -m 0700 /app/data
WORKDIR /app/apps/back-end
ENV NODE_ENV=production
# Bun's process-wide cap on `fetch`es in flight (default 256), one queue for
# every provider. `lib/captcha.ts` caps siteverify at 64 of them; this keeps
# the rest clear of a captcha flood however the per-caller caps move.
ENV BUN_CONFIG_MAX_HTTP_REQUESTS=512
EXPOSE 3000
# `oven/bun` creates this user (uid 1000) but does not switch to it. Everything
# above stays root-owned, so code run through an upload parser cannot rewrite
# the application or its `node_modules`.
USER bun
# The exec form, and the executable invoked directly rather than through
# `bun run start`: both are required for `SIGTERM` to reach the handlers in
# `server.ts`, which every graceful-shutdown guarantee in
# `reports/coolify-deployment.md` depends on — Docker signals PID 1 and nothing
# else. `bun run <script>` SPAWNS the script and does not forward signals on its
# single-script path (oven-sh/bun#41478; only `--filter`/`--parallel` do), and
# a shell form would make `sh` PID 1 unless it `exec`s.
#
# `NODE_ENV=production` is the `ENV` above, read at run time
# (`scripts/build-binary.ts`), which is what `start` also sets; if that script
# gains anything else, this line has to gain it too.
CMD ["/app/bin/api"]
