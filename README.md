# app

A Bun-workspaces monorepo: an Elysia API, a Next.js dashboard, and the package
of validation, types and constants both of them import.

| Workspace         | Package          | What it is                                                  |
| ----------------- | ---------------- | ----------------------------------------------------------- |
| `apps/back-end`   | `@app/back-end`  | Elysia API on Bun; PostgreSQL via `bun:sql`, local SQLite   |
| `apps/front-end`  | `@app/front-end` | Next.js dashboard (Pages Router)                            |
| `packages/shared` | `@app/shared`    | Code both apps compile: schemas, types, contract, constants |

## Prerequisites

Bun, at the exact version in the root `package.json`'s `packageManager` field.
Nothing here needs Node: `bun install` runs `scripts/require-bun.mjs`, which
refuses any other package manager, an older Bun, a foreign lockfile in any
workspace, and a workspace whose `packageManager` disagrees with the root's.

## Commands

Install from the root only. There is one `bun.lock`; a lockfile inside a
workspace is a mistake the guard rejects.

```sh
bun install

# one workspace
cd apps/back-end && bun run dev
bun run --filter @app/front-end dev

# every workspace that defines the script, plus the root-level files
bun run typecheck       # all three workspace tsconfigs, using bun check
bun run lint
bun run format:check
bun run test            # the back-end unit tier
```

Each app's own `package.json` lists its full script set (`test:all`, `smoke`,
`db:generate`, `check:schema-drift`, …). Git hooks come from the root
`lefthook.yml` and run each job inside the workspace it names; `bun run verify`
inside `apps/back-end` runs the whole pre-push set by hand. The pre-push hook
itself (`scripts/push-scope.mjs`) leaves out what the pushed commits cannot
affect: the other app's slow jobs, both apps' for a push of workflows or this
file alone, or every check but the secret scan and the document references for
a push of root prose alone. `bun run verify:push` at
the root runs that hook's choice for what the branch is about to push, without
pushing. After pulling a change to `scripts/install-git-hooks.mjs`, run
`bun run prepare`: the installed hooks carry its patches.

### Development on one origin

The API refuses a browser's write from any origin but its `PUBLIC_URL`, and
another port is another origin. So `next dev` listens on 3000 and passes
`/api` on to the API on 3001, as the proxy in front of both does in production.

| File                  | Line                                        | What it is                                   |
| --------------------- | ------------------------------------------- | -------------------------------------------- |
| `apps/back-end/.env`  | `PUBLIC_URL=http://localhost:3000`          | The origin the browser sees                  |
| `apps/back-end/.env`  | `PORT=3001`                                 | Where the API listens (3000 when unset)      |
| `apps/front-end/.env` | `NEXT_PUBLIC_URL=http://localhost:3000`     | The same origin                              |
| `apps/front-end/.env` | `NEXT_PUBLIC_API_URL=http://localhost:3000` | The same again: calls go through the rewrite |

Then, from the root, `bun run dev:api` and, in a second terminal,
`bun run dev:web`. If the API listens elsewhere, set `DEV_API_URL` for
`dev:web` (default `http://localhost:3001`). The rewrite is in
`apps/front-end/next.config.js`; `dev:mock` and production builds have none.

Type checking uses [Bun's built-in checker](https://bun.com/docs/runtime/check).
Run `bun check -p apps/back-end` from the root to check one workspace.
TypeScript stays installed for Next.js, ESLint and editor support.

Tests and app startup do not run type checking automatically. Run
`bun run typecheck` separately when needed.

Current commands and deployment instructions use `bun check`. Historical
review results retain the TypeScript commands that actually produced them.

## Bun 1.5.0 adoption

The [Bun 1.5 release](https://bun.com/blog/bun-v1.5) covers the whole 1.4
series too. The earlier sections below record decisions at those releases.

### Executables

The API image builds the server and SVG worker together with
[`bun compile`](https://bun.com/docs/compiler) via `Bun.build` and
`compile.aot`. To reproduce the native build from `apps/back-end` on Windows
x64, run the following command.

```sh
bun --no-env-file scripts/build-binary.ts --aot --target=bun-windows-x64 --outfile=dist/api.exe
```

Use the host target for AOT. Omit `--aot` for the trimmed bytecode build
or to cross-compile. The Docker build argument `API_COMPILER=bytecode`
selects that fallback. Both builds keep the addon, worker, dependency
patch checks, source maps and runtime environment checks.

The AOT server and the shared probe both block code generation from strings
in strict mode. With Bun AOT alone, Elysia tried to compile `OPTIONS /` at
startup and the listener never opened. The Elysia build plugin now generates
the route handlers before Bun compiles the executable, with the runtime
handler compiler stripped. The bytecode fallback still uses runtime compilation.

Route capture imports `app.ts` in a separate process with disposable settings,
all optional channels and the development routes enabled. Production-only
capture missed the development sign-up handler. Registration, CORS and
security headers still use the deployment environment. The production smoke
test checks the runtime origin and requires both `POST /api/dev/sign-up`
and `GET /openapi` to return 404.

The readiness probe shares the image's pinned runtime. After the first
upgrade set the Coolify **health check** command (type CMD) to
`bun --aot-program-file /app/bin/healthcheck.aot`. Leave the start command empty.
See [deployment and rollback](apps/back-end/reports/coolify-deployment.md).

Initial comparison before Elysia precompilation on Windows x64, Bun 1.5.0,
six alternating runs per
executable. Time to first anonymous response from `/api/health/storage`,
peak working set sampled 400 ms later, then 80 warm-up requests and
1,500 requests at concurrency six. Values are medians, with the upper
middle observation for six samples. The route returns 401 without a database
query. These figures do not predict authenticated throughput or Linux latency.

| API build        | File (MB) | First response (ms) | Working set (MB) | Requests/s |
| ---------------- | --------: | ------------------: | ---------------: | ---------: |
| Bytecode         |     206.3 |                 437 |            127.7 |     15,637 |
| Trimmed bytecode |     137.8 |                 366 |            127.8 |     19,064 |
| AOT              |     130.7 |                 200 |             68.3 |     18,634 |

A second paired run compared Bun AOT alone with the strict build including
precompiled handlers (131.1 MB). With the same sampling procedure, first
response went from 115 to 101 ms and working set from 68.0 to 65.5 MB.
Anonymous readiness throughput went from 31,836 to 38,270 requests/s.
An unauthenticated upload POST returning 401 went from 14,939 to 17,401
requests/s. Compare within each run only. Machine load differed between
runs and neither route measures a successful upload or a database query.

For the probe, 20 timed calls per variant against a local responder took
54.6 ms from source, 33.0 ms bundled, 23.9 ms with a shared runtime and
19.1 ms as a trimmed executable (medians). The shared program adds 2.3 MB
to the image versus 71.5 MB for the standalone executable.

### Tooling and application changes

- `bun check` reuses incremental results in all three workspaces. Use
  `bun check --force` when the cache is untrusted. Git and Docker ignore
  `*.tsbuildinfo`.
- `bun run lint:assertions` runs Bun's `bun:test/valid-expect` rule across
  both apps. The existing ESLint checks still enforce security, module
  boundaries and framework rules. The unit runner checks its flag list
  against Bun and refuses outside file lists. The frontend tests set
  `NODE_ENV=test` so mocks throw on a contract violation. They use
  `--react-compiler`, which caught a table test calling a component outside
  React. It now checks the rendered cell. Next still builds with its own compiler.
- Binding tests use one eager `import.meta.glob` for registration and
  source checks. The audit and executable tests collect process results
  with `Promise.allKeyed`. Small OpenAPI changes include a bounded
  `Bun.diff` patch alongside the contract summary.
- Editor CSS uses the minimum versions from the CSS browserslist. Search
  retains the PostgreSQL 18 length of four newly normalized kana ligatures.
  Relative imports in the Tailwind configuration and its theme dependency
  removed Turbopack resolution warnings with identical hashes for all eight
  production stylesheets in the comparison build.
- Concurrent SQLite opens retry a busy WAL switch within the existing lock
  timeout. A held lock still fails the open before migrations run.
- Both the boot smoke test and the readiness check use `proxy: false`.
  With an HTTP proxy configured, even a request to 127.0.0.1 used the proxy
  in the local test. After the change both the source and compiled probes
  reached the local server directly. CI sets an unreachable proxy for the
  container probe so a regression fails the check.
- The runtime supplies the changes to SQL, SQLite, HTTP, compression, ICU,
  allocation, idle CPU, bundling and installs. Existing code already uses
  `Bun.FetchSession`, SQL arrays, `bun fmt`, isolated tests and a hoisted
  frozen install. Keep the existing TLS edge, Next.js standalone server,
  Drizzle mappings and R2 client. There is no direct TLS listener, public
  library build, Vitest migration, Redis service, ZIP workflow or WASM
  loader needing the new APIs. The normal test tiers retain their preloads,
  coverage and mocks. AOT is exercised by running the actual API executable.

### Other trials and limits

- The compiled Next standalone server started, but Next reported a failed
  Date hook and the build reported an unresolved `react-dom/server` import.
  Keep the existing Next standalone entry point.
- ESLint still runs all existing checks. Bun's linter matched seven seeded
  diagnostics on three backend files. On identical file sets, the two tools
  agreed at the root and in shared, but Bun reported 38 additional diagnostics
  in the API and 20 in the frontend. A test plugin on `db/index.ts` received
  TypeScript's program and `getTypeAtLocation` under ESLint. Both were
  missing under Bun even with `--type-aware`. Unicorn falls back to syntax
  checks in that case, including on the database client's `.then()` calls.
- A warm-cache offline install and a normal frozen install of the API and
  shared workspace each took about 40 seconds on Windows. `bun pm fetch`
  rejected workspace filters. Keep the existing filtered Docker layers.
- Cancelling a local PostgreSQL sleep query worked and the connection
  remained usable. Readiness shares in-flight queries across callers, so
  a single caller timing out must not cancel the query for everyone.
  Keep the existing database timeouts and pool watchdog.
- The image encoder writes WebP, so the JPEG byte limit cannot replace its
  quality floor and resizing loop. Browser uploads still require validation
  before storage. No server download currently buffers a response just to
  save it to disk.

## Bun 1.4.5 adoption

The [release notes](https://bun.com/blog/bun-v1.4.5) describe a security
release: HTTP/1.1, HTTP/3, TLS, DNS and Zstandard fixes, plus SQLite 3.54. The
workspace runtime pins, `@types/bun` and both Dockerfiles moved together.
CI reads the root pin automatically.

| Change                                | Project decision                                                                                                                     |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Security and dependency fixes         | Supplied by the runtime/image upgrade; no code change.                                                                               |
| SQLite 3.54 `ALTER TABLE` restriction | `lib/sqlite` migrations never add, rename or drop a `rowid`, `oid` or `_rowid_` column, and no code calls `setAuthorizer()`.         |
| Stricter custom root CA validation    | The app trusts only bundled roots. The SMTP deadline test's loopback CA is the one custom root, and the process tier passes with it. |

### Bun 1.4.4 adoption

The [release notes](https://bun.com/blog/bun-v1.4.4) were checked against the
runtime, tooling and database integrations.

| Feature                                                        | Project decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `bun fmt`                                                      | Formatting scripts and Git hooks use the native formatter with the existing Prettier configs and ignore files; its output matched Prettier's on every tracked file. Both configs group Bun imports explicitly. Prettier and its plugins stay installed: back-end ESLint runs `prettier/prettier`, and the front-end scripts `build-icons`, `generate-manifest` and `sync-community-themes` call Prettier's API with the project config. `bun fmt --doctor`'s removal list does not see those uses. |
| `bun check` improvements                                       | All workspaces already use the native checker, so the upgrade supplies the improvements without changing tsconfig boundaries or introducing project references.                                                                                                                                                                                                                                                                                                                                    |
| SQL and SQLite fixes                                           | Supplied by the runtime upgrade. Keep transaction deadlines, the separate list/probe pools, pool watchdog and shutdown draining until re-measured; three fixes bear on earlier findings and are the ones to re-test: `idleTimeout`/`maxLifetime` no longer close a busy connection (the reason the pools in `apps/back-end/db/index.ts` set neither), a pool that lost connections grows back, and TCP keepalive fails a query whose server vanished.                                              |
| Arrays in `Bun.SQL`                                            | A JavaScript array now binds as a PostgreSQL array, so the two-factor preflight and the media id lists pass arrays directly instead of building literals or one parameter per id.                                                                                                                                                                                                                                                                                                                  |
| `minimumReleaseAge` units and per-version exclusions           | The policy stays in seconds: Bun before 1.4.4 refuses `"3d"` and would stop before the runtime guard explains why. An urgent release inside the window is exempted alone with `--minimum-release-age-excludes=…,<name>@<version>` (`bunfig.toml`).                                                                                                                                                                                                                                                 |
| Coverage reporting                                             | A whole-tier run keeps its full report while focused configuration reruns still execute. Narrowed runs retain their own coverage. Coverage thresholds are unchanged. Each focused row writes its own JUnit file the same way.                                                                                                                                                                                                                                                                      |
| libc-filtered Linux installs                                   | Applies only to lockfile entries that carry a `libc` field, and none does yet; Renovate updates add it package by package. Not regenerated wholesale.                                                                                                                                                                                                                                                                                                                                              |
| Install retry, hoisted linker, Headers and stream improvements | Automatic where applicable. Keep the hoisted linker and frozen lockfile.                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `query.cancel()`                                               | Available for explicit PostgreSQL cancellation, but it does not replace server-enforced transaction deadlines or the final check before commit.                                                                                                                                                                                                                                                                                                                                                    |
| `bun pm fetch`                                                 | The Dockerfiles already cache dependency installs before copying source; no additional fetch/offline layer is needed for the current build.                                                                                                                                                                                                                                                                                                                                                        |
| SQL transforms, COPY streams and SQLite functions/hooks        | No current application requirement. Keep Drizzle's column mapping and the existing bounded cache/rate-limit operations.                                                                                                                                                                                                                                                                                                                                                                            |

Renovate continues to group Bun runtime, Docker and type updates.

### Bun 1.4.3 adoption

The [release notes](https://bun.com/blog/bun-v1.4.3) were checked against the
current integrations and deployment:

| Feature                                                       | Project decision                                                                                                                                                                             |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Bun.FetchSession`                                            | Adopted in `themes:sync`: at most six idle connections, matching the existing request batch size, disposed on success or failure. Request deadlines remain in place.                         |
| Server CPU/HTTP, TLS, PostgreSQL and SQLite fixes             | Supplied by the runtime/image upgrade. Existing transaction deadlines, error handling and graceful-shutdown safeguards still serve separate purposes.                                        |
| `crypto.randomInt`, rejected promises and CSS bundling fixes  | Existing OTP/backup-code generation, theme discovery and `build-editor-css.ts` already use these operations. No API migration is needed.                                                     |
| Proxy matching and install tarball pruning                    | Automatic when applicable. Preserve the deployment's proxy environment and CI's frozen lockfile; neither needs a new setting.                                                                |
| `CompressionStream` levels and `If-Range`                     | No application compression stream or local-file download service to migrate. Media downloads use R2 URLs.                                                                                    |
| Native S3 streaming fixes                                     | Keep the AWS SDK: R2 requires checksum readback, conditional creation, copy metadata and batch deletion. Equivalent native-client behaviour has not been established.                        |
| Code-generation restriction                                   | A probe confirmed that blocking strings makes `z.compile` fall back to interpreted validation; strict compilation throws. Enabling it would remove the fast path used by route registration. |
| `Bun.ModuleGraph`                                             | No multi-instance host here. Retain the existing test harness and its database/process ownership guards.                                                                                     |
| Compiled bytecode profiles, JIT tuning and wider chunk hashes | The API runs from source; Next.js builds the dashboard. Revisit if introducing a compiled API image or split Bun JavaScript bundles, with startup/memory measurements.                       |

## The shared package

`packages/shared/src` is imported by package name — `@app/shared/validation/rules`,
`@app/shared/api/users`, `@app/shared/types` — never by a relative path across
workspaces. It ships TypeScript source: Bun runs it as is, and the front-end
lists it in `transpilePackages`.

Everything in it runs in Bun **and** in the browser bundle, and every consumer
type-checks it inside its own program. Hence the rules:

- No `@/` alias, no import from either app, no Bun- or Node-only API, no
  server-only environment variable.
- Environment is read by literal name (`process.env.NEXT_PUBLIC_X`). Next
  inlines only literal reads; a dynamic lookup is `undefined` in the browser.
- A gate over a **server-only** value — anything read from a secret or a
  non-`NEXT_PUBLIC_` variable — belongs in `apps/back-end`; see
  `apps/back-end/lib/otp/config.ts`. A gate over a **public** (`NEXT_PUBLIC_*`)
  value may throw at load here, and three do: `config.ts` on an unknown IANA
  zone, `validation/otp.ts` and `validation/two-factor.ts` on a malformed or
  incoherent channel/method list. That is the intended outcome — the value is
  inlined at build, so a typo fails `next build` and the back-end's boot instead
  of resolving to a silent default in production. Do not add a load-time throw
  for anything else.
- Written to the back-end's strictness (`noUncheckedIndexedAccess`), the
  stricter of the two consumers.

What lives there and why:

- `validation/*` — the Zod schemas the API parses requests with. The front-end
  validates forms against the same schemas.
- `api/*` — one `endpoint()` entry per route: method, path, params, query,
  body, response, refusals and policy. The server binds a handler to it, the
  front end calls it with `api(entry, …)`, the mocks answer it with
  `mock(entry, …)`, and the OpenAPI document is generated from it.
  `api/wire.ts` builds and parses every body: successes, and errors as RFC
  9457 problems (`application/problem+json`).
- `api/better-auth.ts` — the entries for this project's own Better Auth
  plugin endpoints under `/api/auth`, which the server builds with
  `pluginEndpoint()` rather than `bind()`. The corrections to Better Auth's own
  generated paths live in the back-end
  (`apps/back-end/lib/http/openapi/better-auth-tables.ts`).
- `auth-fields.ts` — the Better Auth `additionalFields`, so the server's
  `betterAuth()` and the client's `inferAdditionalFields()` share one
  declaration.
- `types/`, `permissions/constants`, `config`, `messages/*`, `http-status`,
  `error-codes`, `error-class`, `data-table/*`, `images/*`, `utils`, `time` — the
  isomorphic modules that used to be copied between the two apps.

## Dependencies

Bun installs this workspace with the **hoisted** linker (`bunfig.toml`), the
flat `node_modules` layout the applications were written against. A three-day
release-age floor applies to every install (`minimumReleaseAge`); Renovate's
security alerts bypass it, and an urgent fix inside the window is installed
once with `--minimum-release-age=0`.

A package declared in more than one manifest carries the **same specifier** in
each. `bun run check:deps` (`scripts/check-dependency-parity.mjs`) enforces it
at commit, push and CI: one `bun.lock` still resolves two specifiers to two
copies, nested under the workspace that asked for the second, and
`bun dedupe --check` cannot collapse two majors. To add a package another
workspace already declares, install it with that workspace's specifier —
`bun add zod@4.6.5` inside the app — or run the check and copy what it prints.
Bun catalogs will replace the script once Renovate can update them; the
script's header says when and how.

The root `overrides` force a version on packages that ask for an older one, for
a published advisory. `check:deps` also runs `scripts/check-overrides.mjs`,
which fails once no installed package needs an entry any more and says what to
remove. `domutils`, `parse5`, `domhandler`, `dom-serializer` and
`parse5-htmlparser2-tree-adapter` are one set, for `juice` (pasting into the
editor) and `svgo`; `patches/domutils-README.md` has their reasons.

The `overrides` force `katex` past the releases `@platejs/math` and
`micromark-extension-math` ask for, which GHSA-238p-pmpm-9mq7 affects.
`apps/front-end/scripts/build-editor-css.ts` fails the build once Plate pins
another release. Drop the override only when, without it, `bun why katex` shows
no release below 0.18.2 and `bun run audit` (in `apps/back-end`) passes.

## Deployment

The back-end ships as a container built from `apps/back-end/Dockerfile` with the
**repository root** as build context, because the lockfile and `packages/shared`
live there. Coolify settings, environment, storage, health checks and the
operational runbook are in `apps/back-end/reports/coolify-deployment.md`.

On Coolify the front-end is a second container, from `apps/front-end/Dockerfile`
with the same build context; the same file has its settings. Whatever hosts the
front-end (Coolify, Vercel, Cloudflare) must build from the
repository root with `apps/front-end` as the project directory, and must rebuild
when `packages/shared` changes: the shared schemas are compiled into both
deployments, and the `NEXT_PUBLIC_*` configuration they read must be set
identically for both.

## Layout of a change

- Something both apps need → `packages/shared`.
- An endpoint → its contract entry in `packages/shared/src/api`, field prose in
  the `*.docs.ts` beside its schema, and a `bind()` in
  `apps/back-end/modules/<domain>`. The steps are in
  `apps/back-end/docs/framework-migration.md`.
- Server-only behaviour, database, auth internals → `apps/back-end`.
- Engineering standards for each app are in its own `CLAUDE.md` / `AGENTS.md`.
