# Desktop Test-Suite Reconciliation — The Five Pre-Existing `pc-server` Failures

**Workstream:** make the `pc-server` test suite green again by fixing five pre-existing, unrelated failures
**Repository:** `rikkahub-desktop` · branch `main` @ `7b3364b` (clean; in sync with `origin/main`)
**Date:** 2026-11-30
**Status:** remediation landed on main (`6b21d27` test reconcile + `c7b33a6` auth guard). Suite baseline is green; keep this doc as the failure archaeology.

---

## 1. Executive summary

The desktop (`rikkahub-desktop`) repository currently has **1,499 passing, 11 skipped, and 5 failing** tests in
`pc-server` (1,515 tests across 174 files, ~53 s on this Windows box). The five failures are **pre-existing**:
they reproduce on the clean upstream baseline `c28575a`, and none of them is caused by the two workstreams that
just landed (`4cea1a4` English-only UI, `7b3364b` removal of the Chinese-only search providers).

They are not one bug. They are **three independent root causes** plus one latent sibling issue:

| # | Test(s) | Root cause | Class |
|---|---------|-----------|-------|
| F1–F3 | `fetchProviderBalance 端到端(issue5)` × 3 | e2e fixture omits `id`/`name` required by the `Provider` contract; the OAuth credential resolver dereferences `provider.name` | stale test fixture |
| F4 | `2.0.0-preview-v4 预置供应商重排迁移` | behavior-lock still asserts SiliconFlow sunset, but the owner's later commits re-instated SiliconFlow and emptied `SUNSET_PROVIDER_IDS` | stale behavior lock |
| F5 | `安卓独有字段透传(产品决策②)` | all 16 functional assertions pass; the `finally` block's `rmSync` hits Windows `EBUSY` on the temp data dir | Windows e2e hygiene |
| L1 | (not failing) `conversations/message-queue.test.ts` | a fixture provider without `name` triggers the same TypeError; the test passes because it asserts the failure path | latent fixture trap |

The goal is **not** to change product behavior. The goal is to reconcile the suite with the behavior the product
*actually* has today, close the fixture/contract gaps that produce opaque errors, and make the Windows e2e cleanup
deterministic — so CI and local runs can be trusted as a regression gate again.

The remediation is deliberately small, surgical, and split as follows:

1. **`test:` commit** — fix the balance fixture, refresh the stale migration lock, share the proven Windows
   temp-dir cleanup helper, and repair a few comments that now contradict the code they annotate.
2. **`fix(auth):` commit (separate, production)** — two-line guard in `resolveProviderAuthForProvider` so a
   `provider` row without `name` (reachable from hand-edited/legacy `state.json`) degrades into the defined
   apiKey-track / “OAuth credential unavailable” path instead of `TypeError: undefined is not an object`.

---

## 2. Where this workstream sits

Two workstreams were completed and pushed immediately before this one:

- `4cea1a4` — `refactor: make desktop UI English-only` (20 files): removed the `zh-CN` bundle, the language
  switcher and its persistence, deleted `README_ZH_CN.md` / `README_ZH_TW.md`, and pinned
  `SUPPORTED_LANGUAGES = ["en-US"]`. Message-translation targets (8 languages) and the dev missing-key
  `console.error` handler were deliberately preserved.
- `7b3364b` — `refactor(search): remove Chinese-only providers` (12 files): removed Zhipu/Doubao/Metaso/Bocha
  web-search engines from the backend registry, both pickers, provider settings UI, and state normalization
  (with a `removedSearchTypes` filter in `state-load.ts` that preserves the selected service by id and falls back
  to index 0). The Android backup-contract registry was left intact because it describes the backup format, not
  runtime engines.

Both were validated before commit: server typecheck, web typecheck, web unit 422/422, focused server 46/46, and
the full server suite at **1499 / 11 / 5**. The five failures were reproduced on the untouched baseline
`c28575a` in a temporary worktree, which is how we know they are pre-existing and orthogonal.

**So this workstream is suite hygiene, not feature work.** No provider, search, i18n, or UI behavior is meant to
change; where code *does* change (`resolve.ts`), the change is a defensive guard whose behavior is identical for
every well-formed provider.

---

## 3. Baseline: what the suite says today

Command (from `pc-server/`):

```text
bun test
```

Tail of the run:

```text
5 tests failed:
(fail) 安卓独有字段透传(产品决策②) > APP zip 导入 → /settings 可见 → PC 导出 zip 的 settings.json 原样携带 [2845.06ms]
(fail) fetchProviderBalance 端到端(issue5) > 减法算出净余额并两位小数化 [4.65ms]
(fail) fetchProviderBalance 端到端(issue5) > 单字段路径照常 [2.52ms]
(fail) fetchProviderBalance 端到端(issue5) > 非法表达式给友好错误而非崩溃 [4.16ms]
(fail) 2.0.0-preview-v4 预置供应商重排迁移 > 老用户启动即得新顺序+新名,双标记齐全,硅基流动(未配 key)移除 [2.02ms]

 1499 pass
 11 skip
 5 fail
 4713 expect() calls
Ran 1515 tests across 174 files. [52.67s]
```

The 11 skips are environmental/platform gates and intentionally stay skipped: CSP-header tests for a built static
root (3), the vendored-contract cross-checks that need the Android sources checked out (5), and win32-only path
helpers running on non-win32 (3). None of them is related to this workstream.

---

## 4. Failure analysis

### 4.1 F1–F3 — the balance e2e trio share one root cause

**Symptom.** All three `fetchProviderBalance` end-to-end tests die with the same exception, including the test
that is supposed to assert *DSL* error handling — which is the tell that the failure happens **before** the DSL
is ever evaluated:

```text
TypeError: undefined is not an object (evaluating 'provider.name.toLowerCase')
    at resolveProviderAuthForProvider (pc-server/model-providers/auth/resolve.ts:40:14)
    at headersForProvider (pc-server/model-providers/checks.ts:47:17)
    at fetchProviderBalance (pc-server/model-providers/checks.ts:267:19)
```

**The fixture.** `foundation/json-expression.test.ts` builds a stub upstream and passes a hand-rolled provider
object to `fetchProviderBalance`:

```ts
const provider = {
  type: "openai",
  baseUrl: `http://127.0.0.1:${srv.port}`,
  apiKey: "k",
  balanceOption: { enabled: true, apiPath: "/credits", resultPath },
} as any;
```

`as any` hides the fact that the object violates the `Provider` interface, which **requires both** `id` and
`name` (`pc-server/foundation/types/index.ts:47–51`). `resolveProviderAuthForProvider` name-matches subscription
flows at `resolve.ts:37–56` (`provider.name.toLowerCase().includes("gemini oauth")`,
`provider.name.toLowerCase() === "codex"`), so a missing `name` is an immediate crash.

**Why it broke now (git archaeology).** The balance e2e block was added by `afec1f3`
(`fix(balance): 余额取值支持表达式,修复 OpenRouter 减法取不到值`) when `fetchProviderBalance` built headers
straight from `providerHeaders()` — a function that only reads `type`/`apiKey`/`id` and never touches `name`.
The OAuth P2 backend work (`bfa0a33`, `03e55a0`) later introduced `headersForProvider()` and routed it through
`resolveProviderAuthForProvider`, which is correct for real providers but incompatible with the nameless fixture.
The three tests have been red ever since; nobody noticed because the suite was already red for other reasons.

**Why the fixture is the defect, not production.** Every provider that reaches this code in production carries a
name:

- `defaultProviders()` rows all declare `name`;
- custom rows come from the settings form, where the name field is required;
- `findModel()`'s per-model `providerOverwrite` is spread **over** the parent
  (`{ ...provider, ...overwrite, id: provider.id, models: [] }`, `model-providers/index.ts:498–503`), so `name`
  falls through from the parent;
- `normalizeState()` merges persisted rows against defaults by id (`mergeById`), again keeping the default name.

So the plan for F1–F3 is to **complete the fixture** (`id: "stub-balance"`, `name: "Balance Stub"`, plus a
comment explaining why the fields are mandatory). No production behavior is needed to make these tests pass —
as demonstrated by the fact that the identical code path works for every other consumer of
`resolveProviderAuthForProvider` in the suite.

**Caveat that justifies the separate hardening commit.** Persisted `state.json` is *not* schema-validated for
`provider.name`; a hand-edited or legacy row can reach runtime nameless, and today that manifests as the opaque
`[provider] 请求失败：undefined is not an object (evaluating 'provider.name.toLowerCase')` seen in logs (see L1).
A two-line `(provider.name ?? "")` guard converts that into the defined fallback semantics — the name heuristics
simply don't match, so the provider proceeds down the apiKey track or fails with the explicit
`OAuth credential unavailable for <id>` message. That belongs in its own `fix(auth):` commit so the test-only
reconciliation commit stays test-only.

### 4.2 F4 — the reorder-v2 migration lock outlived the product decision it locked

**Symptom.** The first test of `persistence/provider-reorder-v2-migration.test.ts` fails on its fifth clause:

```text
expect(ids).not.toContain(SILICONFLOW)
error: expect(received).not.toContain(expected)
Expected to not contain: "56a94d29-c88b-41c5-8e09-38a7612d6cf8"
```

…and the received provider list plainly contains SiliconFlow (`56a94d29-…`), in the right position, right
after APIMart. Ordering, renaming, anchor placement and the double migration markers all pass; only the
“removal” clause fails. The other five tests in the file pass.

**What happened (git archaeology).**

| Commit | Effect on the sunset mechanism |
|--------|-------------------------------|
| `bd79f14` | `feat(providers): 预置新增 MiniMax/MIMO,下架停维护的 RikkaHub` — `SUNSET_PROVIDER_IDS` = {AiHubMix, 小马算力, 302.AI, AckAI, UnifyLLM, RikkaHub} |
| `9cb86e8` | `feat(providers): 预置供应商重排+改名+硅基流动下架(存量迁移 V2)` — **adds SiliconFlow** to the set and writes this behavior-lock file (user decision 2026-09-26) |
| `e65c73d` | `feat(providers): add Codex and all Rikkahub-Agent providers to provider list` — re-adds SiliconFlow, APIMart, AiHubMix, 小马算力, 302.AI … to `defaultProviders()`, moves the whole sunset list into a dead `_OBSOLETE_SUNSET_IDS` constant, and leaves `SUNSET_PROVIDER_IDS` **empty** |
| `ea6e85a` | `feat(providers): enable dynamic model fetching for Codex and Gemini OAuth…` — deletes the dead `_OBSOLETE_SUNSET_IDS` constant; `SUNSET_PROVIDER_IDS` stays empty |

Net effect: **nothing is sunset anymore.** Every former sunset id is a live preset again —
`model-providers/index.ts:417–422` declares SiliconFlow with the SiliconCloud base URL, and the reorder test’s
own received list shows AiHubMix, AckAI and UnifyLLM back in the merged provider list. The companion test file
`model-providers/index.test.ts` was **already updated** for that reality: it locks “RikkaHub 在默认集” and
“SUNSET 集合不残留在默认供应商里” (trivially satisfied by an empty set). The reorder lock was simply missed —
it is the only stale piece.

**Decision.** The production code — the owner’s own later commits — is the source of truth, and it is coherent:
fresh installs and upgrades now both see SiliconFlow in the preset list, so *removing* it from legacy state
would break upgrade/fresh-install parity (a user who never configured it would lose a row that a new install
gets). We therefore **update the stale behavior lock**, not the product:

- header comment clause ③ flips from “硅基流动未配 key 删除、配过 key 保留” to “硅基流动原样保留（2026-10-22
  恢复预置，下架清单已清空，凭据永不静默删）”;
- test 1 is renamed (`…双标记齐全` without the removal clause) and asserts `expect(ids).toContain(SILICONFLOW)`;
- test 3 keeps its credential-preservation assertion but the comment no longer pretends a sunset rule is active;
- the `legacyState()` doc comment drops “待下架”.

The sunset *filter* itself (`state-load.ts:232–235`) stays in place — it is the mechanism, currently a no-op
because the set is empty, and it will be needed the day something is actually sunset again. Only the stale
*comment* on the V2 migration constant gets a note that the removal half was reverted.

**Comment rot to fix while we are here** (each now contradicts the code below it):

| File:line | Problem |
|-----------|---------|
| `model-providers/index.ts:172–175` | `BUILTIN_PROVIDER_ORDER` header still ends “硅基流动下架”, yet SiliconFlow is listed at `:199` |
| `persistence/state-load.ts:50–52` | V2 migration comment still lists “硅基流动下架” as part of the migration |
| `model-providers/index.test.ts:112` | comment says “下架后不再参与内置排序(回 MAX_SAFE_INTEGER)”, while the assertion directly below is `toBeLessThan(Number.MAX_SAFE_INTEGER)` |

### 4.3 F5 — Windows `EBUSY` in the Android passthrough e2e cleanup

**Symptom.** The test’s **16 `expect()` calls all pass** — import, settings visibility, export round-trip,
including the assistant-level passthrough flag. The red mark comes from the `finally` block:

```text
EBUSY: resource busy or locked, rm 'C:\Users\…\AppData\Local\Temp\rkh-passthrough-e2e-h2ZWv5'
    path: "C:\\Users\\…\\AppData\\Local\\Temp\\rkh-passthrough-e2e-h2ZWv5"
 syscall: "rm", errno: -4082, code: "EBUSY"
    at backup/android-passthrough.e2e.test.ts:139:7
```

**Root cause.** On Windows, a freshly killed child process (`server.ts` with its SQLite conversation DB,
`state.json` writes and log files) releases directory handles asynchronously — `proc.exited` resolves before the
kernel/AV releases every handle. A single `rmSync(..., { recursive: true, force: true })` a few milliseconds
later is inherently racy. This is a test-harness defect, not a product defect: the functional contract the test
locks (Android-only settings fields survive APP→PC import→export) is fully green.

**Proven remedy already in-tree.** `api/origin-relay.e2e.test.ts:70–82` has carried exactly this helper since
the relay work:

```ts
/** Windows 下刚 kill 的子进程可能还攥着 data 目录句柄几百毫秒,rmSync 会 EBUSY——
 *  小睡重试;仍失败就留给 OS 临时目录清理(此时断言已全部完成,残留不影响结论)。 */
function cleanupTempDir(dir: string): void {
  for (let attempt = 0; ; attempt += 1) {
    try { rmSync(dir, { recursive: true, force: true }); return; }
    catch { if (attempt >= 5) return; Bun.sleepSync(150); }
  }
}
```

The same file set also establishes the repo’s convention for deduplicating e2e helpers: when five e2e files had
independently re-implemented the “wait for the port marker” race, the R1-1 batch consolidated them into
`test-utils/e2e-server.ts` (see its header comment). We follow that precedent instead of pasting a third copy:
**promote `cleanupTempDir` to `test-utils/e2e-server.ts`**, call it from `android-passthrough.e2e.test.ts`’s
`finally`, and switch `origin-relay.e2e.test.ts` (three call sites: `:137`, `:154`, `:191`) to the shared import,
deleting its local copy.

### 4.4 L1 — the same nameless-provider TypeError, tolerated elsewhere

While probing `bun test conversations`, the identical exception is **logged but not thrown to the test**:

```text
[provider] 请求失败：undefined is not an object (evaluating 'provider.name.toLowerCase')
```

The source is `conversations/message-queue.test.ts:55`, whose `beforeAll` registers a provider without a `name`:

```ts
providers: [{ id: "p1", type: "openai", baseUrl: "http://127.0.0.1:0", models: [{ id: "m1" }] }],
```

Tests that dispatch through that state hit the crash on the way to their fake upstream, then assert the failure
path, so they stay green. That is why the suite never flagged this fixture: the failure is *expected* there.
It matters for two reasons: (a) the fixture is a trap for anyone who later asserts a success path through it;
(b) it proves the `TypeError` is reachable from ordinary test setup, strengthening the case for the production
guard. Plan: add the missing `name` in the test commit, and land the `resolve.ts` guard in the separate
`fix(auth):` commit.

---

## 5. Remediation plan, file by file

### Commit 1 — `test: reconcile five pre-existing server failures`

| # | File | Change |
|---|------|--------|
| 1 | `pc-server/foundation/json-expression.test.ts` | Stub provider gains `id: "stub-balance"` and `name: "Balance Stub"`, with a comment stating the `Provider` contract requires both and why the auth resolver reads `name`. Fixes F1–F3. |
| 2 | `pc-server/persistence/provider-reorder-v2-migration.test.ts` | Header comment clause ③ updated; test 1 renamed and its removal assertion flipped to `toContain(SILICONFLOW)`; test 3 comment aligned with the empty sunset list; `legacyState()` comment drops “待下架”. Fixes F4. |
| 3 | `pc-server/test-utils/e2e-server.ts` | Adds exported `cleanupTempDir()` (same 5×150 ms retry-then-give-up semantics as the relay helper, same rationale comment). |
| 4 | `pc-server/backup/android-passthrough.e2e.test.ts` | `finally` uses the shared `cleanupTempDir(dataDir)`; drops the now-unused `rmSync` import. Fixes F5. |
| 5 | `pc-server/api/origin-relay.e2e.test.ts` | Imports the shared helper; local copy deleted; the three existing call sites unchanged. |
| 6 | `pc-server/conversations/message-queue.test.ts` | Adds the missing `name` to fixture provider `p1`. Fixes L1. |
| 7 | `pc-server/model-providers/index.ts` | Comment-only: `BUILTIN_PROVIDER_ORDER` header no longer claims SiliconFlow was removed. |
| 8 | `pc-server/persistence/state-load.ts` | Comment-only: V2 migration note records that the removal half was reverted on 2026-10-22. |
| 9 | `pc-server/model-providers/index.test.ts` | Comment-only: the “no longer participates in builtin ordering” line now matches the assertion below it. |
| 10 | `docs/test-suite-reconciliation.md` | This report. |

### Commit 2 — `fix(auth): tolerate missing provider.name in flow detection`

| File | Change |
|------|--------|
| `pc-server/model-providers/auth/resolve.ts` | Two guards: `(provider.name ?? "").toLowerCase()` at the Gemini-OAuth check (`:40`) and the Codex check (`:54`), plus a one-line comment. Behavior is byte-identical for every provider that has a name; a nameless row now falls through to the apiKey track or the explicit “OAuth credential unavailable” error instead of throwing an opaque `TypeError`. |

No other files change. In particular: no lockfiles, no `dist/`, no `pi/` tree, no web-ui files, no CI config.

---

## 6. Decision log

- **D1 — Fix the fixture at the fixture, not the type.** The balance e2e stub circumvented a required-field
  contract with `as any`. Relaxing `Provider` or the resolver’s typing would weaken a contract that every other
  consumer depends on. The fixture is the one place that lied.
- **D2 — Reconcile the stale behavior lock instead of resurrecting the sunset.** The removals were reverted
  deliberately by the owner (`e65c73d`/`ea6e85a` reinstated every preset and emptied the set). Re-enabling
  removal would contradict the current preset list and reintroduce upgrade/fresh-install divergence. When a
  provider is genuinely retired in the future, the mechanism and its lock get updated together, in the same
  change that retires it.
- **D3 — Consolidate the Windows cleanup helper instead of a third copy.** Precedent: the R1-1 batch merged five
  duplicate port-marker waiters into `test-utils/e2e-server.ts`. A shared, bounded retry is also the only
  cleanup contract that is honest on Windows: after assertions pass, residue is the OS temp cleaner’s problem,
  never a test failure.
- **D4 — Keep the `resolve.ts` guard in its own commit.** It is production code; the test-only reconciliation
  should review as test-only. The guard is behavior-neutral for valid providers and strictly improves the
  failure mode for malformed ones (named error vs. `undefined is not an object`).
- **D5 — No broad test renames.** Only the one test whose name encodes the obsolete sunset clause is renamed, so
  CI dashboards/history keep matching every other test by name.

---

## 7. Validation plan

Sequential (the e2e tests bind fixed ports; never run two suites at once):

1. `bun test foundation/json-expression.test.ts` → all green, including the three `issue5` e2e tests.
2. `bun test persistence/provider-reorder-v2-migration.test.ts` → 6/6.
3. `bun test backup/android-passthrough.e2e.test.ts` → 1/1, no `EBUSY`, temp dir gone or left to the OS.
4. `bun test api/origin-relay.e2e.test.ts` → unchanged green after the shared-helper swap.
5. `bun test conversations/message-queue.test.ts` → green, and the `provider.name.toLowerCase` TypeError no
   longer appears in the captured output.
6. `bun test model-providers` → auth resolve/index/shaping/checks suites green with the guard in place.
7. `bun test` (full `pc-server`) → expected **1504 pass / 11 skip / 0 fail**
   (the same 1,515 tests; no test is added or deleted; the five reds flip to green).
8. `bun run typecheck` (`pc-server`) → clean.
9. `cd web-ui && bun test app` → unchanged **422/422**; `bun run typecheck` → clean.
10. `git status` → only the intended files; no lockfile, `dist/`, or `pi/` churn; `git diff` reviewed for
    whitespace/encoding noise (Chinese comments must survive the edits byte-identically where untouched).

Because the previous session already proved these five failures reproduce on baseline `c28575a`, no additional
baseline worktree run is needed; the acceptance signal is the full-suite zero-failure run plus the two
typechecks.

---

## 8. Risks and mitigations

| Risk | Mitigation |
|------|------------|
| R1 — Flipping the migration lock could mask a real reorder regression | The diff is surgical: ordering, renaming, anchor placement, idempotence and backup-restore clauses stay untouched; only the sunset clause flips, and it flips to the behavior proven by `defaultProviders()` plus the owner’s commits. |
| R2 — Retry-on-EBUSY could hide a genuine handle leak | Retries are bounded (5 × 150 ms) and only suppress *cleanup* after every assertion has run; the same pattern has been green in the relay e2e for months. A real leak still surfaces as lingering temp dirs, not as a red test. |
| R3 — `?? ""` in `resolve.ts` could mask malformed providers | It only skips *name-heuristic* flow matching; ids/`oauth.flow` matching is untouched, and missing OAuth credentials still fail with the explicit “OAuth credential unavailable” error. The type contract (`name: string`) is unchanged. |
| R4 — Windows-only flake resurfaces in a future e2e file | The helper now lives in `test-utils/e2e-server.ts` and is exported, so new e2e files adopt it instead of re-inventing `rmSync`. |
| R5 — Suite runtime / flakiness from running e2e twice | Full suite is ~53 s; targeted reruns are seconds, and all runs are sequential with fixed ports unchanged. |

---

## 9. Explicit non-goals

- No product-behavior change: no provider added/removed/renamed, no search-engine or i18n work, no UI change.
- No type-contract loosening: `Provider` keeps `id`/`name` required.
- No resurrecting the sunset mechanism, and no deleting it either — the empty-set filter stays as the future
  extension point.
- No push and no CI-config change; commits stay local for the owner to review/push, matching the previous
  workstreams’ workflow.
- No dependency, lockfile, `dist/`, or `pi/`-tree changes.

---

## 10. Acceptance criteria

- [ ] `foundation/json-expression.test.ts` fully green (the three `issue5` e2e tests included).
- [ ] `persistence/provider-reorder-v2-migration.test.ts` 6/6, with the header comment and test names matching
      the current product behavior.
- [ ] `backup/android-passthrough.e2e.test.ts` green on Windows with no `EBUSY` in the output.
- [ ] `api/origin-relay.e2e.test.ts` green after switching to the shared cleanup helper.
- [ ] `conversations/message-queue.test.ts` green with no `provider.name.toLowerCase` TypeError in the log.
- [ ] Full `pc-server` suite: **0 fail** (expected 1504 pass / 11 skip).
- [ ] `pc-server` typecheck and `web-ui` typecheck clean; `web-ui` unit suite still 422/422.
- [ ] `resolve.ts` guard lands as its own commit; all other changes land in the `test:` commit together with
      this report.
- [ ] `git status` shows no unintended files; working tree clean after both commits.

---

## Appendix A — Failure signatures (verbatim excerpts)

**A.1 balance e2e TypeError (F1–F3)**

```text
> [provider] 请求失败：undefined is not an object (evaluating 'provider.name.toLowerCase')
 38 |     provider.id === "google-gemini-oauth" ||
 39 |     provider.id === "2b6c1f84-73ad-4e35-b0c7-1a9e4d5f8c21" ||
 40 |     provider.name.toLowerCase().includes("gemini oauth") ||
       ^
TypeError: undefined is not an object (evaluating 'provider.name.toLowerCase')
      at resolveProviderAuthForProvider (pc-server/model-providers/auth/resolve.ts:40:14)
```

**A.2 reorder lock assertion (F4)**

```text
67 |     expect(ids).not.toContain(SILICONFLOW);
                      ^
error: expect(received).not.toContain(expected)
Expected to not contain: "56a94d29-c88b-41c5-8e09-38a7612d6cf8"
```

**A.3 Windows cleanup (F5)** — see §4.3; note `16 expect() calls` had already passed when the `finally`
`rmSync` threw.

---

## Appendix B — Commands used for this analysis

```text
# suite state
cd pc-server; bun test                                     # 1499 pass / 11 skip / 5 fail
bun test persistence/provider-reorder-v2-migration.test.ts # 5 pass / 1 fail
bun test backup/android-passthrough.e2e.test.ts            # 1 fail (cleanup only)

# git archaeology
git log --oneline -L 130,140:model-providers/index.ts      # SUNSET set history
git show e65c73d -- model-providers/index.ts               # reinstated presets, emptied set
git log --oneline -S "headersForProvider" -- model-providers/checks.ts
git log --oneline -5 -- foundation/json-expression.test.ts # afec1f3 added the e2e block
```

---

## Appendix C — Consolidated timeline

| When | Ref | Event |
|------|-----|-------|
| — | `afec1f3` | Balance DSL fix adds the `fetchProviderBalance` e2e block; headers still come from `providerHeaders()` → green |
| — | `bcd1a1a` | `model-providers/` extracted; initial `SUNSET_PROVIDER_IDS` = {AiHubMix, 小马算力, 302.AI, AckAI, UnifyLLM} |
| — | `bfa0a33` / `03e55a0` | OAuth P2 backend: `headersForProvider()` routes credential resolution through `resolveProviderAuthForProvider` → balance e2e fixtures start crashing on missing `name` |
| — | `bd79f14` | RikkaHub sunset added |
| 2026-09-26 | `9cb86e8` | V2 reorder+rename migration; SiliconFlow sunset added; behavior lock written |
| 2026-10-22 | `e65c73d` | Owner adds Codex/RikkaHub-Agent providers, **reinstates every preset**, empties `SUNSET_PROVIDER_IDS`, parks the old list in a dead constant |
| 2026-10-22 | `ea6e85a` | Dead constant removed; suite left with 5 pre-existing failures |
| 2026-11-30 | `c28575a` | Baseline for this workstream (upstream/main); failures reproduced in temp worktree |
| 2026-11-30 | `4cea1a4`, `7b3364b` | English-only UI; Chinese-only search providers removed — both pushed, suite unchanged at 1499/11/5 |
| 2026-11-30 | (this work) | Suite reconciliation per §5 — planned |

---

*End of report.*






