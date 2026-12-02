# pc-server

Bun-runtime backend for **Rikkahub Desktop**. `server.ts` is the process host
(instance lock → bind → Origin gate → optional web auth → API/static → async
`bootstrap()`). Domain logic lives in focused modules under this directory —
not a single-file monolith.

## Run from source

```powershell
bun run server.ts
```

Listens on `http://127.0.0.1:17455` by default on the desktop (containers stay
pinned to `0.0.0.0:8080` via `ENV PORT=8080` / `RIKKAHUB_HOST`). All persistent
state lives under `../pc-data/` next to the project root (or
`RIKKAHUB_PC_DATA_DIR` if set).

Override the port or bind address:

```powershell
bun run server.ts --port=8081
# or
PORT=8081 bun run server.ts

# LAN / Docker-style bind (requires a web password — see Auth below)
bun run server.ts --host=0.0.0.0 --password=your-password
```

## Auth (exposed binds)

- Desktop default bind is loopback (`127.0.0.1`) and does **not** require a password.
- Any non-loopback bind (`0.0.0.0`, LAN IP, Docker) **refuses to start** without
  an access password via `--password` / `RIKKAHUB_PASSWORD` or Settings → Data
  Management → Web Server.
- When enabled, `/api/*` requires `Authorization: Bearer <token>` (or
  `access_token` query) issued by `POST /api/auth/token`.

## Analytics

Standalone compiled binaries send anonymous DAU pings (device UUID, date,
version, OS, coarse counters — never chat content or API keys). Opt out with
`RIKKAHUB_ANALYTICS=0`. Source/`bun run` sessions do not report unless
`RIKKAHUB_ANALYTICS=1`. See `app-config/analytics.ts`.

## Compile to a portable Windows exe

```powershell
bun run compile
# → ../dist/rikkahub-pc.exe
```

The exe is fully self-contained: it bundles the server entry plus the Bun
runtime. At runtime it looks for `icons/` and `web-ui/build/client/` next to
itself, then falls back to the source tree.

## Run the smoke test

```powershell
bun run smoke:request-chain
```

Spins up mock LLM, MCP, WebDAV, and S3 servers and exercises the full request
chain end-to-end into a scratch `pc-data/smoke-request-chain/` directory.

## Layout

```
server.ts              # Process host: lock, bind, Origin, auth, routeApi/static, bootstrap
bootstrap.ts           # State load, conversations runtime, SSE, MCP, automation, …
api/                   # HTTP handlers, auth, router, static SPA, SSE
app-config/            # Defaults, prompts, analytics
conversations/         # SQLite conversations, orchestrator, generation apply
engines/               # chat + pi adapters
inference-engine/      # Providers, streaming, GenerationEvent
workspace/             # Path boundary, approvals, shell tools, sandboxing
search/                # Web search / scrape backends
backup/                # WebDAV, S3, Android import/export
persistence/           # state.json store, instance lock, hygiene
foundation/            # Paths, port binding, startup gate, types
scripts/               # request-chain / backup-roundtrip smoke runners
package.json           # start / compile / smoke scripts
```

## Conventions

- New features belong in the matching domain folder; keep `server.ts` as the
  thin process host.
- Aim for short comments that explain non-obvious invariants (throttle
  coalescing, provider quirks, streaming reconnection), not what the code does.
- Provider-specific request building goes through `applyCustomBody`,
  `applyRequestHeaders`, `responseApi*ForProvider`,
  `reasoningPayloadForProvider`. Don't bypass these.
- Streaming is driven by the `StreamHooks` / `GenerationEvent` path into
  conversation apply + SSE broadcast.
- Never log API keys or store them anywhere outside `pc-data/state.json`
  (which is user-local and gitignored).
