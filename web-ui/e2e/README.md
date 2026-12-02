# Web UI e2e smoke (Playwright)

Priority-2 follow-up harness for a real browser smoke covering **chat send** and **settings save**.

## Why this is scaffolded

The SPA boot path depends on `/api/settings`, SSE `/api/events`, conversation list endpoints, and auth/startup gates. Standing all of that up for one PR is heavier than the existing `pc-server` request-chain smoke + the bun UI-path smoke in `app/tests/chat-settings-path-smoke.test.ts`.

This directory is the CI-ready place to grow a full Playwright smoke once a shared mock/boot fixture exists.

## Intended smoke (follow-up)

1. Boot `pc-server` against a temp data dir with a mock OpenAI upstream (reuse `pc-server/scripts/request-chain-smoke.ts` patterns).
2. Serve `web-ui` build (`bun run build` then static/`react-router-serve`).
3. Playwright:
   - open settings → toggle a display setting → assert `POST /api/settings/display`
   - type in chat composer → send → assert `POST /api/conversations/:id/messages` and an assistant reply frame

## Local commands (once `@playwright/test` is installed)

```bash
cd web-ui
bun add -d @playwright/test
bunx playwright install chromium
bun run test:e2e:smoke
```

`smoke.spec.ts` currently asserts the scaffold contract only so CI can wire the job without a flaky SPA boot.
