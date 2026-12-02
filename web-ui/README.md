# web-ui

React 19 SPA for **Rikkahub Desktop**, served by `pc-server` (and wrapped by the
Tauri 2 shell under `src-tauri/`). Built with React Router 7 in **client-only**
(SPA) mode — not the stock SSR template.

## Stack

- React 19 + React Router 7 (SPA / `ssr: false`)
- Tailwind CSS v4 + shadcn/ui
- Zustand stores, ky HTTP client, i18next (`en-US`)
- Tauri 2 desktop shell (`src-tauri/`) with Bun-compiled `rikkahub-server` sidecar

## Development

Backend on `http://127.0.0.1:17455`, Vite on `http://localhost:5173` (proxies
`/api` to the backend):

```bash
# Terminal 1
cd ../pc-server && bun run server.ts

# Terminal 2
cd web-ui
bun install
bun run dev
```

Open `http://localhost:5173` in a browser for frontend-only iteration — the
custom titlebar hides outside the Tauri shell.

## Scripts

| Script | Purpose |
|---|---|
| `bun run dev` | Vite / React Router dev server with HMR |
| `bun run build` | Production SPA → `build/client/` (copied for the sidecar) |
| `bun run typecheck` | `react-router typegen` + `tsc` |
| `bun run test:unit` | Bun unit tests under `app/` |
| `bun run tauri:dev` | Tauri shell + sidecar (desktop) |
| `bun run tauri:build` | Compile sidecar then Tauri/NSIS package |

## Layout

```
app/                   # Routes, components, stores, services, locales
public/                # Static assets (splash.html for Tauri cold start)
src-tauri/             # Rust shell, NSIS installer, sidecar wiring
build/client/          # Production SPA output (gitignored)
```

## Notes

- Product name in UI/shell strings is **Rikkahub Desktop**.
- Project source: https://github.com/jjgordon89/rikkahub-desktop
- Upstream lineage: Android [RikkaHub](https://github.com/rikkahub/rikkahub) and
  desktop forks (`yuh-G` / `pyth0nkod3r`).
