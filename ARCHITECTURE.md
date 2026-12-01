# Background Agent Architecture Review

This review is the output of Trello card **01 · Repository Setup & Architecture Review** (Sprint 1, CS6510 Technical Credit Background Agent). It records how to build and launch the existing extension, where the Sprint 1 Background Agent attaches to it, which constraints apply, and a proposed module layout for cards 02–10.

Sprint 1 scope is a mock detector only, with **no live Claude calls**.

## Overview

Today the extension is **manual and construct-level**. A developer puts the cursor in a Java class, interface, method or field and runs **Analyse for TC**. The extension then makes 8 live Claude calls (one per heuristic), plus one ADR-matching call per candidate, and inserts preview annotations to accept or dismiss.

The Sprint 1 Background Agent adds an **automatic, per-file** path. It watches Java file activity, coalesces, debounces, cools down and deduplicates the triggers, checks a SHA-256 result cache that survives restarts, and only then calls a detector. In Sprint 1 that detector is a deterministic mock.

This document covers how to build and launch the extension, the commands, where the agent attaches to the five existing areas, the constraints it must follow, a proposed `src/background/` layout and contracts, a card-by-card mapping, and the known issues found during the review.

## Build & launch

### Prerequisites

| Tool              | Required                                                             | Verified on card 01      |
| ----------------- | -------------------------------------------------------------------- | ------------------------ |
| Node.js           | **20.19+**, 22.13+ or 24+ (ESLint 10's range)                        | 20.14.0 (see below)      |
| npm               | 10+                                                                  | 10.7.0                   |
| VS Code           | 1.120+ (`engines.vscode`)                                            | 1.145.2                  |
| VS Code extension | **esbuild Problem Matchers** (`connor4312.esbuild-problem-matchers`) | installed during card 01 |

**F5 needs the esbuild Problem Matchers extension.** `.vscode/tasks.json` uses `"problemMatcher": "$esbuild-watch"`, which that extension provides. It's listed in `.vscode/extensions.json` but isn't installed automatically. Without it, F5 fails with `Invalid problemMatcher reference: $esbuild-watch`. Install it with `code --install-extension connor4312.esbuild-problem-matchers`.

If F5 then seems to do nothing, a `watch` task from the failed attempt is probably still running: VS Code waits on it forever, and the task is set to `"reveal": "never"` so nothing shows. Run **Tasks: Terminate Task → All Running Tasks**, then **Developer: Reload Window**, then press F5 again.

The README says Node 18+, but ESLint 10 requires `^20.19.0 || ^22.13.0 || >=24`. On Node 20.14, `npm install` prints `EBADENGINE` warnings, yet lint still runs correctly. Use Node 20.19 or newer to avoid the warnings.

No `.env` or API key is needed to build or launch. The `Anthropic` client in `src/utils/claude.ts` is created at import time, and constructing it without a key does not throw (checked against `@anthropic-ai/sdk` 0.127.0). A missing key only surfaces when **Analyse for TC** actually makes a call. It then shows `Analyse for TC failed: Error: Could not resolve authentication method…`.

That error is raised by the SDK's header validation, which runs while the request is being built and before `fetch`, so **no request leaves the machine and nothing is billed**. Verified on card 01 by running the command on `src/test/creational/prototype/Positive.java` with no `.env`. The message doesn't say how to fix it; a friendlier "set `ANTHROPIC_API_KEY` in `.env`" message would be a small follow-up.

### Steps

From the repository root, the same on Windows, macOS and Linux:

1. `npm install`
2. `npm run compile`
3. Open the folder in VS Code and press **F5** ("Run Extension").

### What happens

- **`npm run compile`** runs `tsc --noEmit`, then `eslint src --max-warnings=0`, then `node esbuild.js`. esbuild bundles `src/extension.ts` into `dist/extension.js` (CommonJS, `vscode` external, `@/` alias resolved) and copies `web-tree-sitter.wasm` and `tree-sitter-java.wasm` into `dist/`.
- **F5** runs the `.vscode/launch.json` "Run Extension" configuration. Its `preLaunchTask` is the default build task `watch`, which runs `watch:tsc` and `watch:esbuild` in parallel, and then it opens an Extension Development Host with `--extensionDevelopmentPath` set to the repository.
- **Activation**: `activationEvents` is `"*"`, so the extension activates at startup, not when the first command runs. The Background Agent therefore starts with the window.
- **Java parser**: `setExtensionPath()` loads the tree-sitter WASM from `<extension>/dist`. If nothing has been built, analysis fails at call time, not at activation.

### Verification on card 01

- `npm run compile` exits 0 and produces `dist/extension.js`, `dist/extension.js.map` and both `.wasm` files.
- `npm run tsc:check` and `npm run lint:check` exit 0.
- `npm run format:check` passes on CI (Linux). On Windows with `core.autocrlf=true`, every file is checked out with CRLF line endings and Prettier (`endOfLine: lf` by default) flags all of them. This is a line-ending artefact, not a formatting problem: `npx prettier --check . --end-of-line auto` passes. To make the local check match CI, use `git config core.autocrlf input`.
- F5 launch without `.env` (after installing the problem-matcher extension and clearing the stale task): the Extension Development Host opens. The bundle loads, and the debug console shows dotenv's `injected env (0) from <repo>\.env` line, meaning no key was loaded. No activation error came from `technicalcredit`.

  The extension-host log confirms activation: `ExtensionService#_doActivateExtension undefined_publisher.technicalcredit, startup: true, activationEvent: '*'`. **Analyse for TC** is available in the host and runs as far as context building. On an empty Java file it stops with "cursor is not inside a class or interface" before any Claude call is made.

  Check the menu in the window titled **[Extension Development Host]**, not the debugging window, where the extension isn't loaded. Use a non-empty fixture such as `src/test/creational/prototype/Positive.java`.

  The remaining debug-console noise comes from other extensions, not this one: VS Code's built-in Copilot "Sign in to GitHub to use the Cloud Agent" rejections, and Node deprecation warnings for `url.parse`, `punycode` and `Buffer()`.

### Sprint 1 demo smoke check (card 09)

This manual check covers visibility only. The offline suite (`npx jest src/test/background`) proves the timing, call counts and restart behaviour (constitution IV); don't use the page to prove those.

1. Press **F5**. In the **[Extension Development Host]** window, the extension activates as above.
2. Open a Java file, for example `src/test/creational/prototype/Positive.java`. Run **Technical Credit: Show Background Status** from the command palette. One tab titled **Technical Credit: Background Status** opens beside the editor. Inside the page, a badge reads "Sprint 1 mock detector".
3. Run the command again. The same tab is revealed, and no second tab appears.
4. Type in the Java file, then stop. The row shows waiting work, `quiet until …`. About 3 s later it shows running, then `current · analysed` with a finding count, and **Analyses** goes up.
5. Type again straight away, then stop. The row shows `cooldown until …` at once, about 10 s after the first analysis finished (30 s before card 15A), with no `quiet until …` first: the cooldown ends later than the quiet period, so it sets the time. While the first analysis is still running, the row can show `after running request` instead. The next analysis starts at the cooldown time.
6. Close the tab. Background analysis continues: the **Technical Credit (Background)** output channel keeps logging.

For the presentation, capture a screenshot or short recording of steps 4 and 5 beside the Java file. Also save the output of `npx jest src/test/background --verbose`. It shows the functional suite's call-sequence, waiting-hash, timer-state and restart cache-hit tests.

### Verification (card 18)

**Proposed (card 18), until its PR is approved.** Constitution principle X: the interactive workflow is proven offline, end to end, and the manual workflow is proven unchanged.

**Commands**

| Command                                     | What it does                                                                                                                                                                                          | Cost                       |
| ------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------- |
| `npm test`                                  | Every offline suite (49 files, 916 tests on 2026-11-30, about 3 s). Excludes `src/test/creational/`, loads no `.env`, and resolves `src/utils/claude.ts` (by any import form) to a module that throws | free                       |
| `npm run test:live`                         | The live heuristic tests in `src/test/creational/`, through `jest.live.config.js`                                                                                                                     | billed; only when asked    |
| `npm run compile`                           | Type-check, lint, bundle                                                                                                                                                                              | free                       |
| `npx prettier --check . --end-of-line auto` | Formatting on a Windows CRLF checkout (CI runs `format-check`)                                                                                                                                        | free                       |
| `npm run measure:live-controls`             | The bounded real-call smoke test (card 15's run); needs `TC_LIVE_MEASURE=1` and an approved `TC_LIVE_BUDGET` of 8–24                                                                                  | billed; only when approved |

**The guard.** `src/test/offlineGuard.test.ts` proves that loading the real client throws in the default run, that the billed tests and `.env` are left out, and that no file under `src/` (tests included) or `scripts/` other than `src/utils/claude.ts` constructs an Anthropic client or imports its class. The resolver (`jest.offlineResolver.js`) matches the resolved file, not the import text, so `./claude`, `../utils/claude.ts` and the alias are all caught. The SDK itself may load offline: `claudeErrors.ts` uses its `APIError` class, and loading it sends nothing.

**What the end-to-end suite runs.** `src/test/background/endToEnd.test.ts` and `endToEndManual.test.ts` (E2E-40) run the production object graph through `assembleBackground` (`src/background/assembly.ts`), the same function the composition root calls, so the suite tests the shipped wiring rather than a copy. Only external boundaries are faked:

| Boundary          | Stand-in                                                                                                                                      |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude client     | `src/test/detection/fakeClaude.ts` (scripted per category; hold and release; records every call)                                              |
| Clock             | `src/test/background/fakeTimers.ts`                                                                                                           |
| Cache storage     | `src/test/background/memoryCacheStore.ts`, shared across a simulated restart                                                                  |
| Usage record      | `MemoryQuotaStore`                                                                                                                            |
| ADR reader        | a fixed empty list                                                                                                                            |
| Editor            | the fake editor in `src/test/background/endToEndHarness.ts`, which drives the real `FileEventHandler`, `PendingPreviews` and `DocumentHashes` |
| `vscode` (manual) | `src/test/detection/vscodeFake.ts`                                                                                                            |

The VS Code adapters the fake editor stands in for are `PendingAnnotation` (its model is proven by `src/test/comment/pendingPreviews.test.ts` and `src/test/background/suggestionFlow.test.ts`) and `SuggestionLens` (`src/test/comment/documentHashes.test.ts`, `src/test/background/suggestionStore.test.ts`). The Java parser is the real one. Fixtures are in `src/test/background/fixtures/e2e/`.

**Traceability.** Every scenario on the card and each acceptance criterion, with the tests that prove it. "E2E-NN" names a test in `src/test/background/endToEnd.test.ts` (E2E-40 and E2E-41 are in `endToEndManual.test.ts`, E2E-42 in `endToEndManualWiring.test.ts`).

| Card scenario                                                                   | Proven by                                                                                                                                                                 | Kind          |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------- |
| Offline suite: fake client, controllable promises, fake clock, persistent cache | E2E-00; `offlineGuard.test.ts` (all)                                                                                                                                      | new           |
| Multiple top-level classes, interfaces and enums                                | E2E-01, E2E-03; `constructEnumeration.test.ts` › returns classes, an interface and an enum in order, with names and positions                                             | new, existing |
| Nested class only within its outer analysis                                     | E2E-04                                                                                                                                                                    | new           |
| Original-file line anchors                                                      | E2E-01, E2E-02                                                                                                                                                            | new           |
| Empty and incomplete files                                                      | E2E-05, E2E-06; `constructEnumeration.test.ts` › gives an empty list for an empty file; `realDetectorSyntax.test.ts`                                                      | new, existing |
| Import and package context                                                      | E2E-03; `constructEnumeration.test.ts` › gives every descriptor the file package and imports, as its own copy                                                             | new, existing |
| Manual and background call the same detection core                              | E2E-40; `detection/backgroundParity.test.ts`                                                                                                                              | new, existing |
| Manual bypasses the background cache, scheduler and live gate                   | E2E-41 (its import graph reaches none of them), E2E-42 (the extension binds it to the unwrapped client)                                                                   | new           |
| Coalescing, debounce, cooldown, in-flight deduplication, latest-pending         | E2E-10, E2E-14; `scheduler.test.ts` › one active request per file (US1), latest pending snapshot (US2)                                                                    | new, existing |
| Global usage limits                                                             | E2E-13; `liveAdmission.test.ts` › paid attempts stay bounded (card 15)                                                                                                    | new, existing |
| Cancellation                                                                    | E2E-14, E2E-22 (cancellation); `scheduler.test.ts` › close and dispose (US4)                                                                                              | new, existing |
| Sprint 1 timing sequence 0 → 1 → 2 → 2                                          | E2E-10 (real detector); `functional.test.ts` › runs the full call sequence 0 -> 1 -> 1 -> 2 -> 2, newest content only (mock)                                              | new, existing |
| Unchanged Auto Save behaviour                                                   | E2E-11; `functional.test.ts` › adds no call or cache lookup for unchanged saves, Auto Saves, opens and activates                                                          | new, existing |
| Cache recheck before launch                                                     | E2E-12                                                                                                                                                                    | new           |
| Independent files                                                               | E2E-13                                                                                                                                                                    | new           |
| Close and dispose cleanup                                                       | E2E-15; `functional.test.ts` › leaves no timers behind once settled, and none after shutdown                                                                              | new, existing |
| Restart and reopen cache reuse                                                  | E2E-16, E2E-30; `functional.test.ts` › serves unchanged files from the cache after a restart, with a fresh call counter                                                   | new, existing |
| Real detector: success, empty findings                                          | E2E-20, E2E-21                                                                                                                                                            | new           |
| Real detector: malformed response, per-type failure, timeout, cancellation      | E2E-22 (four cases)                                                                                                                                                       | new           |
| Real detector: rate limit                                                       | E2E-22 (rate limit); `liveAdmission.test.ts` › failures fail safely through the scheduler (card 15)                                                                       | new, existing |
| Real detector: unavailable or rejected credential                               | E2E-23                                                                                                                                                                    | new           |
| Detector-version mismatch                                                       | E2E-24, E2E-31; `functional.test.ts` › re-analyses every open file once under the new version, with no edit or reopen                                                     | new, existing |
| Failed or obsolete output never cached or shown as current                      | E2E-22, E2E-23, E2E-24                                                                                                                                                    | new           |
| Fresh-result and cache-hit delivery                                             | E2E-30, E2E-16                                                                                                                                                            | new           |
| Display-time and click-time US-09 checks                                        | E2E-31                                                                                                                                                                    | new           |
| Multi-file preview isolation                                                    | E2E-32; `pendingPreviews.test.ts` › leaves other files' previews alone; `suggestionFlow.test.ts` › stays held while a re-preview is half done, even past the quiet period | new, existing |
| Accept and Dismiss                                                              | E2E-02, E2E-32                                                                                                                                                            | new           |
| No editor-edit feedback loop                                                    | E2E-02, E2E-33                                                                                                                                                            | new           |
| Task 16 stale-result eviction                                                   | E2E-17; `staleEviction.test.ts` › C cached, A runs, back to C: after A settles, C is a hit and no second call happens                                                     | new, existing |
| Existing manual-command regression tests                                        | `detection/manualAnalyse.test.ts` (33 snapshots, `--ci`), `backgroundParity.test.ts`, `detectTechnicalCredit.test.ts`, `validateAnswer.test.ts`                           | existing      |
| Live tests kept out of the default command                                      | `offlineGuard.test.ts` › leaves the billed heuristic tests out of the default run and loads no .env                                                                       | new           |
| AC-1: offline suite passes without credential or network, no real API call      | `npm test` with `ANTHROPIC_API_KEY` unset; `offlineGuard.test.ts`                                                                                                         | new           |
| AC-2: Extension Host flow with Preview, Accept, Dismiss and cache reuse         | F5 record below (passed 2026-11-30); offline equivalents E2E-02 and E2E-16                                                                                                | pending       |
| AC-3: manual analysis unchanged; no stale or mismatched result displayed        | E2E-40 to E2E-42, the manual regression tests; E2E-24, E2E-31                                                                                                             | new, existing |
| AC-4: bounded real-call smoke test, reported apart                              | `measurements/ba-18-live-smoke.md` (passed, 8/8 requests)                                                                                                                 | pending       |

Undo isolation across files is proven at model level by `pendingPreviews.test.ts` › leaves other files' previews alone; the end-to-end flow can't re-preview a file while its hints are hidden.

**Extension Host check (F5).** It demonstrates and proves no timing or count (constitution IV).

1. Press **F5**. In the **[Extension Development Host]** window, open `src/test/background/fixtures/e2e/`.
2. Run **Technical Credit: Show Background Status**. The page opens with "Sprint 1 mock detector".
3. Open `MultiType.java`. After the quiet period, a mock hint ("Mock suggestion (not real TC advice)") appears on each class and interface line: two, on `OrderService` and `OrderRepository`. The `Status` enum gets none, because the Sprint 1 mock matches only `class` and `interface` declarations; the real detector analyses all three (E2E-01).
4. Click a hint, then **Dismiss**: the file is back to its original text. Click another and **Accept**: the annotation stays.
5. Close the file without saving and reopen it. The **Technical Credit (Background)** channel shows `cache hit` and no new detector start, and the hints return.

Last recorded result: **passed**, 2026-11-30, on `a2709cd` (the next commit changes only step 3's text). The tester reported every step behaving as written. The channel's log lines weren't captured.

**Real-call smoke test.** `measurements/ba-18-live-smoke.md`. Status: **passed** on 2026-12-01 (UTC): 8 of an approved 8 requests, and all three steps behaved as expected. It is reported separately from the offline verdict.

**Known limitations and deferred work**

- Known issue 37: an accepted annotation leaves the file unparsable for the real detector, so it shows no suggestions until it parses again. E2E-02 asserts this current behaviour.
- The F5 check needs a person; nothing automated drives an Extension Host.
- Only the prototype heuristic has live fixtures (`npm run test:live`). On 2026-12-01 (UTC) its 3 negative tests passed and its 3 positive tests failed. This predates card 18: the tests cast `'prototype'` to `HeuristicCategory`, but it isn't one of the eight categories, so the heuristic prompt reads `undefined` and the expected `category: 'prototype'` is never offered (commit 7f4ad96, "pending heuristics support").

## Command reference

Run every command from the repository root. **Billed** commands make live Claude calls, cost money, and need `ANTHROPIC_API_KEY` in `.env`. Run them only when asked (C3).

| command                                                | purpose                                                                                                                                                                 | when                                                              | cost                            |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------- |
| `npm install`                                          | Install dependencies from `package-lock.json`                                                                                                                           | First setup, or after the lockfile changes                        | free                            |
| `npm run compile`                                      | Type-check, lint (zero warnings), then bundle to `dist/`                                                                                                                | Before a manual launch or a PR                                    | free                            |
| `npm run watch`                                        | `watch:tsc` and `watch:esbuild` in parallel                                                                                                                             | While developing; F5 starts it automatically                      | free                            |
| F5 "Run Extension"                                     | Run the `watch` task and open an Extension Development Host                                                                                                             | To try the extension by hand                                      | free¹                           |
| `npm run tsc:check`                                    | Type-check only (`tsc --noEmit`)                                                                                                                                        | Any time; CI job `tsc-check`                                      | free                            |
| `npm run lint:check`                                   | `eslint src --max-warnings=0`                                                                                                                                           | Any time; CI job `lint-check`                                     | free                            |
| `npm run lint:fix`                                     | Auto-fix lint issues                                                                                                                                                    | When `lint:check` fails on fixable rules                          | free                            |
| `npm run format`                                       | `prettier --write .`                                                                                                                                                    | Before pushing (see the Windows line-ending note above)           | free                            |
| `npm run format:check`                                 | `prettier --check .`                                                                                                                                                    | Any time; CI job `format-check`                                   | free                            |
| `npx jest <path>`                                      | Run only the Jest tests under `<path>`, e.g. `npx jest src/test/background`                                                                                             | Offline unit tests for the Background Agent                       | free²                           |
| `npm test`                                             | Run **every** `src/**/*.test.ts`, including the live heuristic tests; `dotenv/config` loads `.env`                                                                      | Only when explicitly asked                                        | **billed**                      |
| `npm run package`                                      | Production build (minified, no sourcemaps)                                                                                                                              | Release builds                                                    | free                            |
| **Technical Credit: Show Background Status**           | Open or reveal the read-only Background Agent status page (card 09)                                                                                                     | During a demo or a manual check in the Extension Development Host | free                            |
| **Technical Credit: Enable Live Background Analysis**  | Allow paid background calls in real mode for this workspace (card 15)                                                                                                   | Only when this workspace may spend on background analysis         | **billed** once real mode runs  |
| **Technical Credit: Disable Live Background Analysis** | Stop paid background calls for this workspace; analyses that started in real mode are cancelled (card 15)                                                               | Any time                                                          | free                            |
| **Technical Credit: Retry Live Background Analysis**   | Re-resolve the key (`.env` first, then the shell), clear a rejected-key or exhausted-allowance state, re-check the usage record, and re-arm interrupted files (card 15) | After fixing the key, the account or the usage record             | **may trigger billed analysis** |
| `npm run opro`                                         | Bundle and run `scripts/opro.ts`, which regenerates the heuristic prompts using Claude                                                                                  | Only when explicitly asked; it rewrites the tuned prompts         | **billed**                      |
| `npm run measure:live-controls`                        | Card 15's live check of the usage controls; needs `TC_LIVE_MEASURE=1` and `TC_LIVE_BUDGET` 8–24. Without a key it sends nothing                                         | Only after the person paying approves the run                     | **billed**                      |

¹ Launching is free. Clicking **Analyse for TC** in the host makes 8 or more live calls, which are billed.
² Free only when `<path>` holds offline tests alone. `src/test/creational/prototype/*.test.ts` are live tests, so never point `npx jest` at `src/test` as a whole.

CI runs three checks on every PR, and all must pass: `tsc-check`, `lint-check` and `format-check`.

## Integration points

The five areas named on card 01, as they stand on `tc-bg-task01-repo-setup`. "Attachment" says how the Background Agent connects to each one. Constraint ids refer to [Constraints](#constraints).

### Activation entry point

- **Location**: `src/extension.ts`
- **Owns**: `activate()` calls `setExtensionPath(context.extensionPath)`, which starts loading the Java parser's WASM from `dist/`, and then `register(context)`. `deactivate()` is empty, because everything is disposed through `context.subscriptions`.
- **Attachment**: none. All wiring belongs in the command registry, so this file stays two lines of logic.
- **Constraints**: C1
- **Serves cards**: none, since nothing attaches here.

### Command registry

- **Location**: `src/registry.ts`
- **Owns**: creates the single `PendingAnnotation` controller, registers it as a CodeLens provider for `file:` documents, and registers the `technicalcredit.analyseForTC`, `technicalcredit.acceptTCComment` and `technicalcredit.dismissTCComment` commands. Every disposable goes into `context.subscriptions`.
- **Attachment**: one call, `startBackgroundAgent(context)`, from `src/background/backgroundAgent.ts`, **added on card 02** as the last statement of `register`. That function registers its own listeners, timers, storage adapter and, since card 09, the `technicalcredit.showBackgroundStatus` command and its status panel as disposables, so deactivation cleans them up the same way as the existing commands. The existing registrations are left as they are.
- **Constraints**: C1, C7
- **Serves cards**: 02, 04, 10

### Analysis flow

- **Location**: `src/analyse.ts` (the adapter), over `src/detection/detectTechnicalCredit.ts` (the shared core, card 13)
- **Owns**: the manual **Analyse for TC** command, `analyseForTC(controller, client)`. Since card 13 it is a thin adapter:
  1. reads `window.activeTextEditor`, then `buildContext(editor)`;
  2. `findAdrs(workspaceRoot)`;
  3. inside `withProgress`, calls `detectTechnicalCredit({ context, adrs }, client, signal)`. The signal never aborts, because the command has no cancel button. The service makes one call per entry in `HEURISTIC_CATEGORIES` in parallel (8 live calls), then one ADR-matching call per candidate when ADRs exist;
  4. `formatTCComment` for each finding, then `controller.previewAll(...)`.

  `registry.ts` passes the real `callClaude` as `client`. Failures surface as VS Code notifications.

- **Attachment**: the background path must **not** call `analyseForTC`, which owns the editor, progress, notifications and preview. A live background detector (Task 14) wraps `detectTechnicalCredit` behind the `Detector` interface instead (see [Shared detection service (card 13)](#shared-detection-service-card-13)). The manual command bypasses the background cache and scheduler.
- **Constraints**: C2, C5, C6, C7
- **Serves cards**: 10 (splitting manual and background responsibilities), 13 (the shared detection service)

### Context building

- **Location**: `src/context/buildContext.ts`
- **Owns**:
  - `buildContextFromSource(source, anchorLine, anchorCol, languageId, fileName)` is pure and vscode-free. It extracts imports and the package line, gets Java construct metrics from the tree-sitter parser, and resolves the insert line and indent. It returns `TcContext`, or `null` when the anchor is not inside a supported construct or the language isn't Java.
  - `buildContext(editor)` is a thin VS Code wrapper that supplies the cursor anchor.
- **Attachment**: the future live detector reuses `buildContextFromSource` unchanged. The pipeline is **construct-level** (it needs an anchor line and column), while the Background Agent works **per file**, so a live detector has to decide which constructs in a file to analyse. That open item belongs to card 10. The Sprint 1 mock detector doesn't need this module.
- **Constraints**: C1
- **Serves cards**: 03, 10

### Pending-annotation display

- **Location**: `src/comment/pendingAnnotation.ts`. Since card 17 (proposed), its line bookkeeping is the vscode-free `src/comment/pendingPreviews.ts`.
- **Owns**: `PendingAnnotation` (a CodeLens provider and disposable).
  - `previewAll(editor, texts, insertLine)` inserts real comment text above `insertLine` in the given visible editor, dims it with a decoration, and returns one id per text. Until card 17 it first called `dismissAll()` across **all** files; now it replaces only that file's earlier previews.
  - The Accept and Dismiss CodeLenses then keep or delete that text and shift the ranges of later items in the same file. `onDidResolve` and `onDidChangePending` report each outcome and each file's pending count.
- **Attachment**: card 17 (proposed) attaches background results without unsolicited edits:
  - a background hint opens a preview only when clicked, so the edit is the user's;
  - previews in other files stay;
  - the click uses the visible editor it came from;
  - the scheduler holds the file while previews are pending, so their insertions don't retrigger the agent.

  See [Background suggestions (card 17)](#background-suggestions-card-17).

- **Constraints**: C1, C6
- **Serves cards**: 10, 17

## Manual vs background responsibilities

Agreed on card 10. The two paths share building blocks but not control flow.

| Concern                | Manual "Analyse for TC"                                                                                  | Background Agent (Sprint 1)                                               |
| ---------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Trigger                | The user runs the command                                                                                | File open, active-editor change, edit (card 02)                           |
| Unit of analysis       | One construct at the cursor                                                                              | One file snapshot (`DetectorInput`)                                       |
| Detector               | The shared detection service, `detectTechnicalCredit` (live Claude; card 13)                             | Any `Detector`; the mock (card 03) until Task 14 wraps the shared service |
| Cache                  | None: always bypassed                                                                                    | SHA-256 result cache (card 04)                                            |
| Scheduling             | None: runs immediately                                                                                   | Coalesce, debounce, cooldown, in-flight dedup (cards 05–08)               |
| Result display         | `PendingAnnotation` preview, which inserts text                                                          | None in Sprint 1: results go to the cache and inspection only             |
| Live calls in Sprint 1 | Yes, on demand (unchanged)                                                                               | No                                                                        |
| Shared pieces          | `detectTechnicalCredit` (prompts, calls, ADR matching, validation), `buildContextFromSource`, `TCResult` | The same service, wrapped behind a live `Detector` (Task 14)              |
| Never shared           | `analyseForTC()`'s UI flow; `previewAll` for unsolicited results                                         | —                                                                         |

The manual command **bypasses the background cache and all scheduling**, so running it twice on an unchanged class makes the live calls twice. It is **not changed** in Sprint 1.

**Card 13 (proposed)** moved its detection into the shared service and kept the command's behaviour. `src/test/detection/manualAnalyse.test.ts` proves this with snapshots taken before the refactor. Four differences are intended:

1. Previews follow `HEURISTIC_CATEGORIES` order instead of the order the calls finish in.
2. The text after `Analyse for TC failed: ` names the failed step, for example `heuristic "modularity": …`.
3. An answer that fails validation fails the run. Most malformed answers already failed, in `formatTCComment` or `createAdrUserPrompt`.
4. After one call fails, the error shows at once and the calls still in flight are aborted.

A live background detector reuses `detectTechnicalCredit`, which builds on the heuristic prompts and the `TCResult` shape, with a context from `buildContextFromSource` or construct enumeration (card 12). It must not reuse `analyseForTC()` itself (which mixes in active-editor reads, progress and notifications) or call `previewAll` for results the user didn't ask to see.

## Constraints

Every rule below applies to all Background Agent work. The integration points and proposed modules refer to these ids.

| id  | statement                                                                                                                                                                                                                                      | source                                                                                                                                                                          | affects                                                         |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------- |
| C1  | Core logic (context building, detection, scheduling, caching) must be importable without `vscode`. Only adapters and the composition root may import it. Check: Jest (node environment) can load the module.                                   | `CLAUDE.md`                                                                                                                                                                     | All integration points; all proposed modules                    |
| C2  | `src/prompts/heuristics/` is tuned by OPRO and must not be hand-edited. Propose prompt changes and wait for agreement.                                                                                                                         | `CLAUDE.md`                                                                                                                                                                     | Analysis flow                                                   |
| C3  | `npm test` includes live heuristic tests that call Claude and are billed. Run it only when explicitly asked, and run offline tests by path instead.                                                                                            | `CLAUDE.md`                                                                                                                                                                     | Command reference; `test/background/*`                          |
| C4  | Lint tolerates zero warnings (`eslint src --max-warnings=0`), and `eslint-disable` comments are not allowed. Fix the code instead.                                                                                                             | `CLAUDE.md`                                                                                                                                                                     | All proposed modules                                            |
| C5  | Never commit `.env`, and never print `ANTHROPIC_API_KEY` to output or logs.                                                                                                                                                                    | `CLAUDE.md`                                                                                                                                                                     | Analysis flow; `utils/claude.ts`                                |
| C6  | Sprint 1 makes no live Claude calls. Detection uses the mock detector only. **Card 15 (proposed):** in Sprint 2 a background call is live only through the live usage controls, off by default.                                                | `sprint-scope`                                                                                                                                                                  | Analysis flow; Pending-annotation display; all proposed modules |
| C7  | Background modules must never import `@/utils/claude` or `@anthropic-ai/sdk`, except the composition root `backgroundAgent.ts`, which binds `callClaude` for the real detector (card 14, proposed). Check: `grep -rlnE "utils/claude(Errors)?' | anthropic-ai" src/background`lists only`backgroundAgent.ts`, which since card 15 also binds `classifyClaudeError`. (`utils/claudeConfig` holds no SDK and is allowed, card 14.) | `code`                                                          | Command registry; all proposed modules |
| C8  | Do not add any npm dependency without asking the team first. Hashing uses Node's built-in `crypto`, and the fake clock is hand-written.                                                                                                        | `CLAUDE.md`                                                                                                                                                                     | Cache and scheduler modules                                     |

## Proposed modules

**This is a proposal. Card 01 created none of these files. Card 10 created `background/detector/detector.ts`; card 02 created `background/events/*` and `background/backgroundAgent.ts`; card 03 created `background/detector/mockDetector.ts` and the temporary `background/events/detectorRunSink.ts`; card 04 created `background/cache/resultCache.ts`; card 08 created `background/scheduler/scheduler.ts` and retired the run sink; card 06 created `background/scheduler/clock.ts`; card 09 created `background/status/*`; card 11 created `background/detector/versionTracker.ts` and extended the detector contract, mock, file events, monitor, scheduler and status modules; card 12 created `context/enumerateConstructs.ts`, outside `src/background/` because it is context building; card 13 created `detection/*`, outside `src/background/`, because the manual command and the background share it; card 16A extended `background/cache/resultCache.ts` and the scheduler's store call; card 14 created `background/detector/realDetector.ts`, `backgroundDetector; card 15 created the background/live modules, utils/claudeErrors.ts, utils/apiKey.ts and the measurement/liveControls entry points, and extended the scheduler (admission, keeping work the live gate stopped, requeueInterrupted), both detectors, the status modules and `callClaude`; card 15A created `background/scheduler/timeline.ts`and`src/measurement/\*`, and added the scheduler's `observer`option and`callClaude`'s `onUsage`.ts`, `fingerprint.ts` and `utils/claudeConfig.ts`; card 17 created `background/suggestions/*`, `comment/pendingPreviews.ts` and `comment/suggestionLens.ts`, and extended the scheduler (delivery, labeling hold), `PendingAnnotation` and the status view. Each comes with offline tests.** All new Background Agent code goes under `src/background/`, split by responsibility. Paths are relative to `src/`.

| path                                        | responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | cards              | dependsOn                                                                                                                 | vscodeFree                                       |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `background/detector/detector.ts`           | **Created on card 10.** The detector contract: input, output, result/failure types, the `Detector` interface, `isCacheable`, `failureFromAbort`                                                                                                                                                                                                                                                                                                                                                   | 10                 | `comment/tcResult.ts`                                                                                                     | yes                                              |
| `background/detector/mockDetector.ts`       | **Created on card 03.** Deterministic async mock with configurable delay and an inspectable call counter. Reads time through `MockTimers`, a subset of the planned `Clock`. Card 11 added `setVersion` and `onVersionChange`                                                                                                                                                                                                                                                                      | 03, 11             | `detector/detector.ts`                                                                                                    | yes                                              |
| `background/detector/versionTracker.ts`     | **Created on card 11.** `DetectorVersionTracker`: compares the detector identity with the one recorded at the last successful start, records it, handles runtime announcements through an injected `rescan`, and keeps the session's last `VersionChange` for the status page                                                                                                                                                                                                                     | 11                 | `detector/detector.ts`, `cache/resultCache.ts` (the `CacheStore` type), `scheduler/clock.ts`                              | yes                                              |
| `background/detector/realDetector.ts`       | **Created on card 14 (proposed).** `RealDetector` (id `claude`): one enumeration per snapshot, then card 13's service for every top-level type in source order, one at a time, under the scheduler's signal and a file time limit. Skips a snapshot with syntax errors. Receives its `ClaudeClient`, ADR reader and clock by injection                                                                                                                                                            | 14                 | `detector/detector.ts`, `detector/fingerprint.ts`, `context/enumerateConstructs.ts`, `detection/detectTechnicalCredit.ts` | yes                                              |
| `background/detector/backgroundDetector.ts` | **Created on card 14 (proposed).** `BackgroundDetector` (id `technicalcredit`): the one detector the scheduler binds, delegating to the mock or the real detector by mode. Its version is `<inner id>:<inner version>`; a closed live-call gate skips real-mode calls                                                                                                                                                                                                                             | 14                 | `detector/detector.ts`                                                                                                    | yes                                              |
| `background/detector/fingerprint.ts`        | **Created on card 14 (proposed).** `detectorFingerprint(inputs)` and `currentFingerprintInputs()`: the real detector's version, from the model, priming turns, every rendered prompt and `DETECTION_LOGIC_REVISION`                                                                                                                                                                                                                                                                               | 14                 | `prompts/*`, `utils/claudeConfig.ts`, Node `crypto`                                                                       | yes                                              |
| `background/events/fileEvents.ts`           | **Created on card 02.** The file-event contract (`FileSnapshot`, `FileClosedNotice`, `SnapshotSink`), `isSupported`, and the `FileEventHandler` core                                                                                                                                                                                                                                                                                                                                              | 02                 | none                                                                                                                      | yes                                              |
| `background/events/fileEventMonitor.ts`     | **Created on card 02.** Thin adapter: subscribes open, active-editor, change, save and close events, plus the startup scan, and calls the core                                                                                                                                                                                                                                                                                                                                                    | 02                 | `vscode`, `events/fileEvents.ts`                                                                                          | no (adapter)                                     |
| `background/events/loggingSink.ts`          | **Created on card 02.** `SnapshotSink` that logs one line per event (never file text); since card 08 it is the scheduler's inner sink, called before the scheduler's own lines                                                                                                                                                                                                                                                                                                                    | 02                 | `events/fileEvents.ts`                                                                                                    | yes                                              |
| `background/scheduler/scheduler.ts`         | **Created on card 08.** `Scheduler`, the single owner of per-file state: in-flight deduplication (one active request and one latest pending snapshot per file), the cache check before a call, storing after it, and current/stale classification. Card 05 added coalescing; cards 06–07 add debounce and cooldown to the same class                                                                                                                                                              | 05, 06, 07, 08     | `detector/detector.ts`, `cache/resultCache.ts`, `events/fileEvents.ts`; `scheduler/clock.ts` from card 06                 | yes                                              |
| `background/scheduler/clock.ts`             | **Created on card 06.** `Clock` interface only (`now`, plus `MockTimers`' `setTimeout`, `clearTimeout`). The real clock is bound in `backgroundAgent.ts`; the fake is `test/background/fakeTimers.ts`                                                                                                                                                                                                                                                                                             | 06, 07, 09         | none                                                                                                                      | yes                                              |
| `background/scheduler/timeline.ts`          | **Created on card 15A (proposed).** `SchedulerObserver`, `WaitSplit`, `TimingRecord`, `RequestTimeline` and `formatTiming`: one observe-only `timing …` record and line per request or cache hit, on an injected monotonic clock                                                                                                                                                                                                                                                                  | 15A                | `detector/detector.ts`                                                                                                    | yes                                              |
| `background/cache/resultCache.ts`           | **Created on card 04; bounded on card 16A.** `sha256Hex`, the `CacheStore` interface, `ResultCache` (`lookup`, `store(identity, result, { protect })`, `stats`) keyed by workspace + file URI + detector id + detector version. It keeps up to 4 content hashes per scope, evicts the least recently used by a persisted use counter, and validates every stored value on read                                                                                                                    | 04, 16A            | `detector/detector.ts`, `comment/tcResult.ts`, Node `crypto`                                                              | yes                                              |
| `background/assembly.ts`                    | **Created on card 18 (proposed).** `assembleBackground(deps)`: the vscode-free object graph (result cache, mock and real detectors, live controller, background detector, suggestion store, scheduler, presenter) and the labeling hooks, shared by the composition root and the end-to-end suite                                                                                                                                                                                                 | 18                 | every module it constructs; no `vscode`, no `@/utils/claude`                                                              | yes                                              |
| `background/backgroundAgent.ts`             | **Created on card 02** (monitor, logging sink, mock detector, result cache over `context.globalState` and the scheduler so far). Composition root: `startBackgroundAgent(context)` wires the monitor, scheduler, cache and detector, and registers disposables. **Card 14 (proposed):** builds the mock, the real detector (binding `callClaude`, the ADR reader and `fsPath` file names) and the `BackgroundDetector`, reads `technicalcredit.background.detector`, and holds the live-call gate | 02, 04, 08, 11, 14 | `vscode`, `background/*`, `context/findAdrs.ts`, `utils/claude.ts`                                                        | no                                               |
| `background/status/backgroundStatus.ts`     | **Created on card 09.** `BackgroundStatus`: read-only `snapshot()` (label, detector, session counts, `scheduler.files()`, `nextChangeAt`) and `subscribe()` over the scheduler and cache                                                                                                                                                                                                                                                                                                          | 09                 | `scheduler/scheduler.ts`, `cache/resultCache.ts`                                                                          | yes                                              |
| `background/status/statusView.ts`           | **Created on card 09.** Pure `renderStatusHtml(snapshot, { nonce })` and `escapeHtml`: strict CSP, no scripts, forms or inputs                                                                                                                                                                                                                                                                                                                                                                    | 09                 | `status/backgroundStatus.ts`                                                                                              | yes                                              |
| `background/status/statusFeed.ts`           | **Created on card 09.** `StatusFeed`: renders on open, throttled to one per 200 ms after changes, and again at `nextChangeAt`; isolates render errors; all timers on the injected clock                                                                                                                                                                                                                                                                                                           | 09                 | `status/backgroundStatus.ts`, `status/statusView.ts`, `scheduler/clock.ts`                                                | yes                                              |
| `background/status/statusPanel.ts`          | **Created on card 09.** Thin adapter: one `WebviewPanel` beside the editor (revealed if open), `enableScripts: false`, a CSP nonce per render, the feed disposed with the panel                                                                                                                                                                                                                                                                                                                   | 09                 | `vscode`, `status/statusFeed.ts`                                                                                          | no (adapter)                                     |
| `background/suggestions/*`                  | **Created on card 17 (proposed).** `SuggestionStore`, the one delivery boundary: suggestions decided current on read, handled findings, and files hidden while previews are pending. `typeKeysFor`, a key per top-level type from card 12's enumeration. `SuggestionPresenter`, a click's re-check, formatting and mock marking                                                                                                                                                                   | 17                 | `scheduler/scheduler.ts` (types), `cache/resultCache.ts`, `context/enumerateConstructs.ts`, `comment/formatComment.ts`    | yes                                              |
| `comment/pendingPreviews.ts`                | **Created on card 17 (proposed).** `PendingPreviews`: the labeling UI's pending items per file with their inserted text, their outcomes (`accepted`, `dismissed`, `replaced`, `invalidated`), range tracking through reported edits (`applyChanges`), the exact-text guard (`verify`, `previewIntact`), the replacement hold, and each file's pending count. `PendingAnnotation` does the editing                                                                                                 | 17                 | none                                                                                                                      | yes                                              |
| `comment/documentHashes.ts`                 | **Created on card 17 (proposed).** `DocumentHashes`: one content hash per open document version, forgotten when the document closes                                                                                                                                                                                                                                                                                                                                                               | 17                 | none                                                                                                                      | yes                                              |
| `comment/suggestionLens.ts`                 | **Created on card 17 (proposed).** Thin adapter: `SuggestionLens`, one passive hint per type with current findings, and the hidden `technicalcredit.previewBackgroundSuggestion` command                                                                                                                                                                                                                                                                                                          | 17                 | `background/suggestions/*`, `comment/pendingAnnotation.ts`, `vscode`                                                      | no                                               |
| `context/enumerateConstructs.ts`            | **Created on card 12 (proposed).** `enumerateConstructs(source, fileName, languageId)`: one parse, one frozen descriptor per top-level class, interface and enum, each with the manual path's `TcContext`. Card 12 also split `javaParser/index.ts` (`metricsFor`, new `extractTopLevel`), `extractors.ts` (`memberMetrics`, new `extractEnumMetrics`) and `buildContext.ts` (`assembleContext`) without changing the manual context                                                              | 12                 | `context/buildContext.ts`, `context/javaParser`                                                                           | yes                                              |
| `test/background/*.test.ts`                 | Offline unit tests with a fake clock and an in-memory `CacheStore`; never imports `@/utils/claude`                                                                                                                                                                                                                                                                                                                                                                                                | 09                 | the vscode-free modules above                                                                                             | yes                                              |
| `detection/detectTechnicalCredit.ts`        | **Created on card 13 (proposed).** The shared detection service: `detectTechnicalCredit(request, client, signal)` makes the heuristic and ADR-matching calls through an injected `ClaudeClient`, validates each answer, and returns a `DetectionOutcome` in card 10's failure vocabulary. The manual command uses it; Task 14 wraps it in a `Detector`                                                                                                                                            | 13                 | `detection/validateAnswer.ts`, `prompts/*`, `detector/detector.ts`                                                        | yes                                              |
| `detection/validateAnswer.ts`               | **Created on card 13 (proposed).** `parseHeuristicAnswer` and `parseAdrAnswer`. The candidate rules match the cache's read rules, so every finding can be cached (known issue 26)                                                                                                                                                                                                                                                                                                                 | 13                 | `comment/tcResult.ts`                                                                                                     | yes                                              |
| `background/live/liveController.ts`         | **Created on card 15 (proposed).** `LiveController`: the live-call gate's state, the scheduler's `Admission` for real mode (`modeAdmission`), per-analysis reservations (`begin`), and `wrap(client)`, which counts each request and reacts to `LiveCallError`s. One timer at most                                                                                                                                                                                                                | 15                 | `live/usageLedger.ts`, `live/liveErrors.ts`, `scheduler/clock.ts`, `detection/detectTechnicalCredit.ts` (types)           | yes                                              |
| `background/live/quotaStore.ts`             | **Created on card 15 (proposed).** The shared quota record's shape (`QuotaState`: attempts, requests, reservations), its strict parser, the `QuotaStore` interface (`read`, atomic `transact`), and `MemoryQuotaStore` for tests and the smoke check                                                                                                                                                                                                                                              | 15                 | none                                                                                                                      | yes                                              |
| `background/live/fileQuotaStore.ts`         | **Created on card 15 (proposed).** `FileQuotaStore`: the record as one JSON file in the extension's global storage, updated under an exclusive lock file (`wx`) naming its owner, written by rename after the owner token is checked; a lock is broken only when its owner is provably gone; any failure is reported, never thrown                                                                                                                                                                | 15                 | Node `fs`, `path`, `scheduler/clock.ts`                                                                                   | yes                                              |
| `background/live/quotaLedger.ts`            | **Created on card 15 (proposed).** `QuotaLedger`: 400 paid attempts and 3,200 requests per rolling 24 h per machine; atomic `admit` with a per-analysis reservation; `record` per request; rebases future-dated entries; fails closed                                                                                                                                                                                                                                                             | 15                 | `live/quotaStore.ts`, `scheduler/clock.ts`                                                                                | yes                                              |
| `background/live/liveErrors.ts`             | **Created on card 15 (proposed).** `LiveCallError` and its kinds (`auth`, `rate-limit`, `allowance`, `limit`, `other`)                                                                                                                                                                                                                                                                                                                                                                            | 15                 | none                                                                                                                      | yes                                              |
| `utils/claudeErrors.ts`                     | **Created on card 15 (proposed).** `classifyClaudeError`: SDK errors to `LiveCallError`, outside the core; never carries the provider's message                                                                                                                                                                                                                                                                                                                                                   | 15                 | `@anthropic-ai/sdk`, `live/liveErrors.ts`                                                                                 | yes                                              |
| `utils/apiKey.ts`                           | **Created on card 15 (proposed).** `resolveApiKey`: `.env` takes precedence over the shell for `ANTHROPIC_API_KEY`; pure, tested offline                                                                                                                                                                                                                                                                                                                                                          | 15                 | `dotenv`                                                                                                                  | yes                                              |
| `utils/claudeConfig.ts`                     | **Created on card 14 (proposed).** The model, max tokens, per-call timeout and JSON-priming turns, without the SDK or `.env`, so the fingerprint reads them offline. `utils/claude.ts` imports them unchanged                                                                                                                                                                                                                                                                                     | 14                 | none                                                                                                                      | yes                                              |
| `measurement/*`                             | **Created on card 15A (proposed).** Tooling, never loaded by the extension. `traces.ts` and `replay.ts` are the offline timing replay. `liveSample.ts` is the budgeted live sample core, and `liveLatency.ts` its opt-in entry point (`npm run measure:live`), the only file here that imports `@/utils/claude`. Evidence goes to the top-level `measurements/`                                                                                                                                   | 15A                | `background/*`, `context/enumerateConstructs.ts`, `utils/claude.ts` (entry only)                                          | yes                                              |
| `test/detection/*.test.ts`                  | **Created on card 13.** Offline tests with a fake Claude client; `@/utils/claude` is mocked to throw if anything loads it. `manualAnalyse.test.ts` pins the manual command's calls and previews, using a virtual `vscode` mock                                                                                                                                                                                                                                                                    | 13                 | `detection/*`, `analyse.ts`                                                                                               | yes, except `analyse.ts` behind the virtual mock |

Design notes:

- **The scheduler owns all per-file state.** Card 07 defines the earliest start as `max(lastChange + debounce, lastCompletion + cooldown)`, which needs debounce, cooldown, coalescing and in-flight state together. Separate wrappers would each repeat the same bookkeeping.
- **Time is injected.** The scheduler and mock detector read time only through `Clock`, so card 09's fake-clock tests and the scripted 0 → 1 → 2 → 2 demo are deterministic without patching globals. Since card 06, `Clock` extends the mock's `MockTimers` with `now()`, and `backgroundAgent.ts` passes one real clock to both, so one fake (`createFakeTimers()`) drives both in tests. For the scheduler and the mock detector, only the composition root binds `Date.now` and the global timers. The file-event monitor separately stamps `observedAt` with `Date.now` in its own adapter, on the same time base. The mock's own `realTimers` default predates this and is unused in production.
- **No new dependencies.** Hashing uses `crypto.createHash('sha256')`, and storage goes through a small `CacheStore` interface, so tests use an in-memory store (C8).
- **No storage adapter.** `vscode.Memento` (`context.globalState`) already satisfies `CacheStore` structurally, as `TextDocument` satisfies card 02's `MonitoredDocument`, so the proposed `cache/vscodeCacheStore.ts` was not needed (card 04). The composition root passes `context.globalState` directly and never calls `setKeysForSync`, so results stay on the machine that produced them.
- **The dependency direction is one way**: adapters → core. Only the "no" rows import `vscode` (C1), and nothing under `background/` but the composition root imports `@/utils/claude` (C7).

## Proposed contracts

The detector contract is agreed on card 10 (pending review). The file-event hand-off is agreed on card 02, the result cache on card 04, and the scheduler's in-flight rules on card 08.

### Detector (card 10)

**Agreed on card 10, pending the scheduler author's review.** Source: `src/background/detector/detector.ts`, covered by the offline test `src/test/background/detectorContract.test.ts`.

The scheduler talks to a detector only through this interface, so the Sprint 1 mock can be replaced by a live detector without redesigning the scheduler.

```ts
import type { TCResult } from '@/comment/tcResult';

export interface DetectorInput {
  readonly workspaceId: string;
  readonly fileUri: string; // string, not vscode.Uri (C1)
  readonly languageId: 'java';
  readonly version: number; // editor document version at capture time
  readonly contentHash: string; // SHA-256 hex of `content`, computed by the caller
  readonly content: string;
}

export interface DetectorFinding {
  readonly line: number; // 0-based class/interface declaration line
  readonly result: TCResult; // existing shape; always is_tc_candidate: true
}

export interface DetectorOutput {
  readonly detectorId: string;
  readonly detectorVersion: string; // covers code and configuration
  readonly findings: readonly DetectorFinding[]; // empty = valid, cacheable success
}

export type SkipReason = 'syntax-errors' | 'live-disabled' | 'too-many-types'; // card 14; card 15 adds too-many-types (proposed)
// Card 15 (proposed): `timeout`, `cancelled` and `failed` may carry `gateClosed: true` when the live-call gate
// closed while the analysis ran; the scheduler then keeps the content for one retry. Never cacheable.

export type DetectorFailure =
  | { readonly kind: 'timeout' }
  | { readonly kind: 'cancelled' }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'skipped'; readonly reason: SkipReason }; // card 14: no call made, on purpose

export type AbortFailure =
  | { readonly kind: 'timeout' }
  | { readonly kind: 'cancelled' };

export type DetectorResult =
  | { readonly ok: true; readonly output: DetectorOutput }
  | { readonly ok: false; readonly failure: DetectorFailure };

export interface Detector {
  readonly id: string;
  readonly version: string; // known before any call, so the cache can skip calls
  analyse(input: DetectorInput, signal: AbortSignal): Promise<DetectorResult>;
  onVersionChange?(listener: (version: string) => void): () => void; // card 11, optional
}

export function isCacheable(result: DetectorResult): boolean; // result.ok
export function failureFromAbort(signal: AbortSignal): {
  ok: false;
  failure: AbortFailure;
}; // TimeoutError → 'timeout', else 'cancelled'
```

**Failures are returned, not rejected.** Promise rejections can't be typed, and a discriminated union forces every caller to handle the failure branch. It also makes the caching rule a single `ok` check, and keeps expected outcomes like cancellation out of exception handling. The card 01 draft rejected with a plain `{ kind }` object. That would fail the repo's `no-throw-literal` lint rule if written as `throw { kind: … }` in an `async` method, though not if written as `Promise.reject(…)`.

| #   | Rule                                                                                                                                                                                                                             | Who            |
| --- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------- |
| 1   | `analyse` resolves on a later tick and never blocks editing                                                                                                                                                                      | Every detector |
| 2   | `analyse` never rejects; problems are returned as `ok: false`                                                                                                                                                                    | Every detector |
| 3   | Never edit a document, show UI, or touch `vscode`                                                                                                                                                                                | Every detector |
| 4   | Honour `signal`: once it aborts, resolve promptly with `failureFromAbort(signal)`                                                                                                                                                | Every detector |
| 5   | `output.detectorId` equals `this.id`; `output.detectorVersion` equals the `version` in effect when the call started (rule 14)                                                                                                    | Every detector |
| 6   | Findings are candidates only, with the existing `TCResult` shape and a 0-based declaration `line`                                                                                                                                | Every detector |
| 7   | Depend only on this module, never on a concrete detector                                                                                                                                                                         | Every caller   |
| 8   | Own the timeout policy (`AbortSignal.timeout`, combined with cancellation via `AbortSignal.any`). **Card 14 (proposed):** the real detector also bounds each file by its own limit (`fileTimeoutMs`) and reports it as `timeout` | Every caller   |
| 9   | Cache only when `isCacheable(result)` is true; empty results are cacheable, failures never are                                                                                                                                   | Card 04        |
| 10  | Treat an unexpected rejection (a defect) as `{ kind: 'failed', message }`                                                                                                                                                        | Card 08        |
| 11  | Never import `@/utils/claude` or `@anthropic-ai/sdk`. **Card 14 (proposed, Sprint 2 wording):** the real detector receives a `ClaudeClient` by injection, and only `backgroundAgent.ts` binds `callClaude`                       | Every detector |
| 12  | `version` changes whenever prompts, model, model configuration or detection logic change in a way that can change findings; never for timing-only settings                                                                       | Every detector |
| 13  | A detector whose `version` can change while it lives implements `onVersionChange`, calling listeners synchronously after `version` returns the new value and never for a no-op; one that doesn't keeps `version` fixed           | Every detector |
| 14  | A version change never aborts or alters calls already started; their output carries the version they started under                                                                                                               | Every detector |
| 15  | **Card 14 (proposed):** return `skipped` only when no call was made for the snapshot on purpose. It is never cacheable and not a completion (scheduler rule 10)                                                                  | Every detector |

Rules 12–14 are **Proposed (card 11)** until its PR is approved. Rule 15, the `skipped` kind and the card 14 notes on rules 8 and 11 are **Proposed (card 14)**.

**Mock detector (card 03)**, in `src/background/detector/mockDetector.ts`:

- `id` is `'mock'`, the default `version` is `'mock-1'`, and the default delay is 2 s. A delay of 0 still answers on a later tick, and cancellation answers at once.
- Under the default behaviour, findings depend only on the content: one sample finding per `class` or `interface` declaration line, or none.
- `callCount` counts every call on entry, including cancelled and failed ones. `calls()` returns the file, document version, content hash and outcome of each call, never the file text.
- `behaviour: { kind: 'findings' }` and `{ kind: 'fail' }` change the results, so they require a `version` other than `'mock-1'`. Card 04 relies on this: old results can't hit under a new version. The delay is never part of the version.
- **Card 11 (proposed):** `version` is a getter. `setVersion(v)` applies the constructor's rules, is a no-op for the current version, and otherwise announces through `onVersionChange`. The extension sets it from `technicalcredit.background.mockDetectorVersion` (default `mock-1`), at start and on every change of that setting. The setting is application-scoped (user settings only), because the identity it changes is recorded once for every window (see "Detector version tracking").

These are extras on the concrete class. The scheduler must still depend only on `Detector`.

### Result cache (card 04)

**Agreed (card 04; rules 2, 3, 5 and 7 on card 16A, ratified on BA-16).** Source: `src/background/cache/resultCache.ts`; tests in `src/test/background/resultCache.test.ts`, `boundedCache.test.ts` and `staleEviction.test.ts`.

**Stale-result policy (BA-16)**: a result can settle after its file has moved on, and storing it must not cost the current content its entry (known issue 24). BA-16 offered two policies; the team selected the second, built on card 16A:

- **Selected, a bounded multi-result cache**: up to 4 content hashes per workspace, file URI, detector id and version (rule 2), least recently used first by a persisted use counter. The file's current and pending content are protected, so a stale store evicts something else or is not retained.
- **Rejected, skipping stale writes**: never caching a result whose content is no longer the open document's. It keeps the current entry, but discards the stale content's result, so every return to that content costs another analysis.
- **Why**:
  - **Cost**: a re-analysis costs 8 Claude requests per top-level type, at about $0.0067 each (about $0.05 per type), and 8.8 s for a 1-type file up to 22.5 s for a 3-type one before a current result appears (`measurements/ba-15a-latency.md`).
  - **Reverts are common**: undo, reverting an AI-assisted edit, or switching branches returns a file to recent content, which is a hit under this policy within 4 distinct contents.
  - **Storage stays bounded**: at most files × detector versions × 4 results of metadata, never source text. Card 14's activation prune keeps only the current versions' scopes (known issue 23).
- **Limit**: cycling through more than 4 distinct contents of one file evicts the least recently used result, and returning to it is analysed again. This is the documented bound, not a regression.

1. **Identity**: a lookup hits only if workspace id, file URI, detector id, detector version **and** content hash all match. The hash is `sha256Hex(content)`, the same value the detector receives as `contentHash`; line endings are not normalised.
2. **Up to four results per file and version (card 16A)**: card 04 kept one entry per file and version, so a stale result stored after the file changed replaced the newer content's entry (known issue 24). Now:
   - **Storage**: the key is `technicalCredit.resultCache.v2:` + `JSON.stringify([workspaceId, fileUri, detectorId, detectorVersion])`, and the value holds 1 to `CACHE_CAPACITY` (4) entries with distinct content hashes.
   - **Duplicates**: storing a hash already present replaces that entry (`replaced: true`) and takes no extra slot.
   - **Eviction**: a fifth hash evicts the least recently used entry. A store or a hit counts as use, and a hit writes its recency at once, unless its entry is already the most recent. Recency is a per-scope use counter, not a timestamp, so it is deterministic under any clock and survives restarts.
   - **Protection**: `store(identity, result, { protect })` never evicts a hash in `protect`. The scheduler passes the file's current and pending content (rule 4 below). When every entry is protected, the new result is not retained (`skipped`, reason `protected`). The scheduler never protects more than 2 hashes, so with a capacity of 4 it never gets this outcome; the cache keeps it so that `protect` is safe for any caller and capacity.
   - **Bound**: at most 4 detector outputs per scope; scopes themselves are not pruned (known issue 23).
3. **Only successes are stored**: `store` skips anything `isCacheable` rejects (contract rule 9) and any output whose detector id or version differs from the identity's. Empty findings are stored. **Card 16A:** a `stored` outcome says whether it `replaced` an entry and which hash it `evicted`, if any. A `get` that throws during a store gives `failed`, rather than overwriting entries the cache couldn't read.
4. **Versions never cross**: a result stored under one detector id or version is never returned under another. Older versions keep their entries, so rolling back hits again.
5. **Unreadable means miss**: every stored value is validated on read. Another format, a corrupt value or a throwing `get` is a miss; a failing `update` is a `failed` outcome. `lookup` and `store` never throw or reject. **Card 16A:**
   - **Validation**: a scope is validated as a whole: format 2, 1 to 4 entries, distinct hashes, distinct uses within the counter, and every finding. One bad entry makes the scope `unreadable`, and the next store replaces it.
   - **No v1 migration**: card 04's `technicalCredit.resultCache.v1:` entries are never read, so each file is analysed once more after the upgrade.
   - **Recency failures**: a hit's recency write that fails is counted, never an error.
   - **Concurrent writes**: values whose `update` hasn't settled are read before storage, so concurrent operations on one scope in one window never lose each other. Across windows they can (known issue 27).
6. **No reaction to a version change**: the cache never starts an analysis. A new version simply misses on the next lookup; proactive re-analysis is card 11 (see "Detector version tracking").
7. **No logging**: callers log from the returned outcomes, with counts, the first 8 hash characters, `detectorId@detectorVersion` and the URI, never file text or findings. `stats()` counts hits, misses and store outcomes since activation; card 16A adds `evicted`, `notRetained` and `recencyFailures`. A `lookup(identity, { recheck: true })` repeats a lookup whose miss the caller already counted, so only a hit counts (card 11's slot queue).

### File events → scheduler (cards 02 and 05)

**Agreed (card 02).** Source: `src/background/events/fileEvents.ts`.

The event monitor is the only background module that touches VS Code document events. It turns them into plain notifications for the vscode-free scheduler. **The monitor reports; the scheduler decides.**

| VS Code event                        | Forwards                     | When                                                        |
| ------------------------------------ | ---------------------------- | ----------------------------------------------------------- |
| Already-open documents at activation | `'startup'` snapshot         | each supported document, once                               |
| Detector version change (card 11)    | `'version'` snapshot         | each loaded supported document shown in a tab, once         |
| `workspace.onDidOpenTextDocument`    | `'open'` snapshot            | the document is supported                                   |
| `window.onDidChangeActiveTextEditor` | `'activate'` snapshot        | the newly active document is supported                      |
| `workspace.onDidChangeTextDocument`  | `'edit'` snapshot            | the document is supported and `contentChanges` is non-empty |
| `workspace.onDidSaveTextDocument`    | `'save'` snapshot            | the document is supported (manual save or any Auto Save)    |
| `workspace.onDidCloseTextDocument`   | `FileClosedNotice` (no text) | the document is supported                                   |

**Supported** means `languageId === 'java'` and `uri.scheme === 'file'`. Everything else (`untitled`, `git`, output channels, non-Java files) is ignored without an error.

```ts
export type TriggerKind =
  | 'open'
  | 'activate'
  | 'edit'
  | 'startup'
  | 'save'
  | 'version'; // card 11

export const NO_WORKSPACE_ID = 'no-workspace'; // files outside every workspace folder

export interface FileSnapshot {
  readonly workspaceId: string; // workspace folder URI string, or NO_WORKSPACE_ID
  readonly fileUri: string;
  readonly languageId: 'java';
  readonly version: number;
  readonly content: string; // full text, read together with version
  readonly trigger: TriggerKind;
  readonly observedAt: number; // ms, from an injected `now` (Date.now in production)
}

export interface FileClosedNotice {
  readonly workspaceId: string;
  readonly fileUri: string;
  readonly observedAt: number;
}

export interface SnapshotSink {
  submit(snapshot: FileSnapshot): void; // synchronous; records state only
  closed(notice: FileClosedNotice): void; // synchronous; records state only
}
```

`FileSnapshot` uses the same field names as `DetectorInput`, so the scheduler builds a detector input by adding `contentHash` only.

**Producer guarantees (card 02):**

1. Only supported documents reach the sink.
2. Every event that passes the filter is forwarded once, immediately and in order. The monitor never merges, delays, drops or hashes, and never calls a detector.
3. `'edit'` is only sent when the change carries at least one content change.
4. `content` and `version` are read together, synchronously, so they always match.
5. Duplicates are expected: opening a file usually gives `'open'` then `'activate'` with the same version, and a `'save'` repeats the latest edit's version and text.
6. `closed` arrives when VS Code disposes the document, which may be some time after the tab closes, or not at all (#20).
7. If the sink throws, the error is logged to the **Technical Credit (Background)** output channel and later events are still delivered.
8. After deactivation, nothing more is forwarded. All listeners are registered through `context.subscriptions` via `registry.ts`.

**Rescans (Proposed, card 11):** `FileEventHandler.startup(docs)` now returns how many documents it forwarded, and `rescan(docs)` forwards each supported document as `'version'`, in the given order, returning the count. The monitor exposes `startupCount` and `rescan()`. Its rescan reads `workspace.textDocuments` and passes them through the pure `rescanOrder()`, which keeps only documents shown in a text tab or either side of a text diff tab (`window.tabGroups`) and orders them active editor, visible editors, then the rest. Unloaded background tabs are never loaded. The guarantees above apply to `'version'` snapshots too.

**Consumer obligations (card 08 onwards; agreed 2026-11-17; 1–2 amended on card 05):**

1. **Unchanged reports**: any snapshot (`'save'`, Auto Save, `'open'`, `'activate'`, `'startup'` or `'edit'`) whose content hash and detector version equal the latest snapshot received for that open file means no new content. It is a repeat: it must not start an analysis, look up the cache or reset the debounce timer (card 06). Content is compared by hash rather than `version`, because a save repeats the last edit's version and text, and an edit followed by its undo changes the version but not the text.
2. **Duplicates**: a repeat of the pending content leaves it untouched, and newer different content replaces it, so each file holds at most one pending snapshot (card 05).
3. **Closes**: the scheduler decides what happens to pending or in-flight work for a closed file, for example cancelling through the detector's `AbortSignal`. The monitor only reports.
4. `submit` and `closed` stay synchronous and never throw, because they run inside editor event listeners.
5. Text inserted by the manual **Analyse for TC** preview arrives as a normal `'edit'` and is absorbed by the debounce. No special case is needed in Sprint 1.

Since card 08, `backgroundAgent.ts` plugs in the `Scheduler`, which wraps `loggingSink.ts`. The logging sink writes one line per event (never file text) to the **Technical Credit (Background)** output channel, then the scheduler logs its own decision. Card 03's temporary run sink, which cancelled a file's previous call on every new snapshot, is gone.

**Fan-out sink (Proposed, card 19).** The monitor's single sink is now `fanOutSink([scheduler, importIndex], onError)` (`src/background/events/fanOutSink.ts`). Each target receives every snapshot and close, the scheduler first, each inside its own `try`/`catch`; an error goes to the existing `describeSinkError` log line and the next target still receives the event. Producer guarantees 1–8 and consumer obligations 1–5 are unchanged, and the scheduler receives exactly the events it received before.

### Scheduler (cards 08, 05, 06 and 07)

**Agreed (card 08; rules 2 and 6 amended and rule 9 added on card 05; rules 2 and 8 amended on card 06; rules 2, 7 and 8 amended and rule 10 added on card 07; rule 3 amended and rule 11 added on card 11, **proposed** until its PR is approved; rule 12 added on card 15A, **proposed**; rule 13 added on card 17, **proposed**).** Source: `src/background/scheduler/scheduler.ts`. Changing a rule needs the team's agreement.

1. **One state per file**, in memory, keyed by `JSON.stringify([workspaceId, fileUri])`, never by content hash. In-flight state is never written to the result cache.
2. **Idle file**: a repeat of the file's latest snapshot logs `unchanged` and does nothing else (rule 9). Any other snapshot waits as pending work for its quiet period (rule 8) and any cooldown (rule 10), then is looked up in the cache. A hit logs `cache hit` and starts nothing; a miss logs `cache miss (<reason>)` and starts exactly one call. That happens inside `submit` only when nothing makes the work wait (quiet period off, and no cooldown running); otherwise `submit` just records pending work, and the lookup and call happen once the work is due and no request is running.
3. **Active file**: a snapshot never starts a call and never aborts the running one. Content is compared by hash: the running content is a `duplicate of running`, the pending content a `duplicate of pending`, and a change back to the running content is `pending cleared`. Any other content becomes the single pending snapshot (`pending`, then `pending replaced`). Since card 11 the running request covers a snapshot only if the current detector version is also the one it runs with: after a version change the same content becomes pending work, and runs once the old-version request settles.
4. **Settling**: the outcome is logged; a success is stored under the content actually analysed (`cache stored` or `cache store failed`) **before** the slot is released, so the next lookup sees it. Failures are never stored. **Card 16A:**
   - While the file is open, the store passes `protect`: the file's latest snapshot hash and its pending one, each once. A closed file protects nothing.
   - An eviction adds `cache evicted sha <8> <detectorId>@<version> <uri>` after `cache stored`.
   - A result that every protected entry kept out would log `cache not retained (protected) <suffix>`. It can't happen while `CACHE_CAPACITY` (4) exceeds the 2 protected hashes; the line is defensive, and only a test double reaches it.
5. **Current or stale**: a success is `result current` only if its hash is the file's latest snapshot, its detector version is the current one, and the file is open; otherwise `result stale`. It is cached either way, but only a current result may ever be shown. `onSettled` reports `stored` and `eligible` without file text.
6. **Release**: after every outcome (success, failure, rejection, cancellation, failed store), the slot is freed and only the latest pending snapshot goes through rule 2. A failure is never retried without a new meaningful change, a reopen or a restart; an unchanged report is never one.
7. **Close** drops the pending snapshot (`pending dropped (closed)`) and lets the running request finish. An idle closed file is forgotten, unless its cooldown is still running (rule 10). **Dispose** aborts every running request, clears all state, and ignores everything afterwards. A late settlement never changes newer state.
8. **Quiet period (card 06)**: pending work becomes eligible at `lastChangeAt + quietMs` (`DEFAULT_QUIET_MS`, 3000; `0` disables it; the constructor rejects anything not finite or above Node's 2³¹−1 ms timer limit). `fileState().eligibleAt` exposes when work may start: the later of this deadline and the cooldown's (rule 10), with `waitingFor` (`'quiet'` or `'cooldown'`) saying which. A first report counts as a change; repeats never move it.
   - Stats: `pendingHeld` and `pendingReplaced` count pending work for any of three reasons: behind a running request, inside a quiet period, or inside a cooldown (rule 10). Use `fileState()` (`active`, `eligibleAt`, `waitingFor`) to tell which.
   - Wake-ups: a file holds one wake-up while it has pending work, set for its next check. That is first its quiet deadline (`quiet until <iso> …`), when the cache is consulted, then, if the cache missed during a cooldown, the cooldown's end (`cooldown until <iso> …`). A new change moves it rather than adding one. It is cleared on dispatch, cache hit, `pending cleared`, close and dispose. When it fires, it re-checks that it is still current, the file is open, work is pending and no request runs, and only then goes through rule 2's cache lookup.
   - With a request running: a wake-up starts nothing. When the request settles, pending work that is due starts at once. Otherwise it keeps waiting, and its wake-up moves to its next check if that changed.
9. **Repeats (card 05)**: a snapshot is a repeat when the file is open and its content hash and detector version equal the latest snapshot's. A repeat changes nothing but the `duplicates` count: no cache lookup, no call, no change to pending work, and `lastChangeAt` in `fileState` stays put. That value is the `observedAt` of the latest first report or real change, for card 06's quiet period. A repeat on an idle file logs `unchanged`; on an active file it logs `duplicate of running` or `duplicate of pending` (rule 3). A reopen after close is a first report; a file kept for its cooldown keeps only its completion time (rule 10). A new detector version makes unchanged content new work. `pendingCount()` returns the number of files holding pending work.
10. **Cooldown (card 07)**: after every detector completion (a request that settled with success, failure, cancellation or timeout), no new detector call starts for the file before `lastSettledAt + cooldownMs`. The default is `DEFAULT_COOLDOWN_MS`, 10000 since card 15A (**proposed**; 30000 before, see `measurements/ba-15a-latency.md`, "Decision"); `0` disables it, and it is validated like `quietMs`. Cache hits, repeats and dropped work are not completions, so none of them starts or restarts a cooldown. **Card 14 (proposed):** nor is a `skipped` settlement. It leaves `lastSettledAt` unchanged, is logged as `<id> skipped: <reason> #n v<version> <uri>`, and is the file's latest outcome with `ok: false` and `skipped`.
    - The cooldown limits detector calls, not cache answers. Once pending work's quiet period has passed, the cache is checked even during a cooldown: a hit clears the work at once, at no cost. A miss waits out the cooldown, and the cache is checked again right before the call (rule 2).
    - The cooldown is the second half of rule 8's `eligibleAt`, the time a call may start; `waitingFor` says which deadline sets it. There is still one wake-up per file and one "is it due" check.
    - A closed file with nothing running or waiting is kept while its cooldown runs, with `open: false`, no pending work and no timer, so closing and reopening a tab cannot bypass the limit. Its `fileState()` stays visible until then, and no longer: `fileState()` treats an expired record as absent. Expired records are also swept on every `closed()` and replaced by the next report.
    - Cooldowns are in memory only; a restart forgets them, and the result cache still stops unchanged content from being re-analysed.
11. **Global limit (card 11, proposed)**: at most `maxConcurrent` detector calls run at once across all files (`DEFAULT_MAX_CONCURRENT`, 2; `0` = no limit; the constructor rejects anything but a non-negative safe integer). `running()` returns the count.
    - Due work that can't start is still looked up in the cache: a hit clears it at no cost. A miss logs `waiting for slot (<n> running) …`, counts `slotWaits`, and joins a FIFO slot queue with no timer. `fileState().waitingFor` is `'slot'`.
    - When any call settles, freed slots go to queued files in order, each re-checked and looked up again before its call (another window may have stored it meanwhile); that recheck doesn't count a second miss. While others wait, a settling file's own due follow-up joins the back of the queue and counts in `followUps` when it starts from there; otherwise it starts at once as before.
    - Close and a replacement that is no longer due take a file out of the queue; a replacement that is still due keeps its place. `dispose` clears the queue.
    - Log lines about a running or settled request name the version it ran under.
    - **Admission (card 15, proposed):** `SchedulerOptions.admission` is asked right before a call takes a free slot, after the cache lookup, so a cache answer never waits for it. A refusal queues the work in the same FIFO queue with no timer, logs `waiting for live (<reason>)`, and counts `liveWaits` (not `slotWaits`). `fileState().waitingFor` is `'live'` while a slot is free but admission refuses, `'slot'` otherwise. Each `onChange` drains the queue in order, stopping at the first refusal. No `admission` admits everything, as before.
    - **Keeping what the live gate stopped (card 15, proposed):** only with an `admission`. When a request settles as a `live-disabled` skip (it sent nothing), or as a failure marked `gateClosed`, and its content is still the file's latest with nothing newer pending, the content becomes pending again instead of being dropped (`pending kept (live closed)`), so it waits for the gate. A `gateClosed` run gets one retry (`pending kept for one retry (live closed)`); if that retry is interrupted too, the content is kept as `interrupted` (shown in `fileState()`) and waits for a new edit or `requeueInterrupted()`, which Enable and Retry call (`pending re-armed (retry live)`). Close and a new edit drop it. Ordinary failures are never retried.
12. **Observer (card 15A, proposed)**: `SchedulerOptions.observer` is optional, and observe-only.
    - **When it is told:** `changed` (new work: a first report or a meaningful change), `due` (with a `WaitSplit`), `cacheHit` (with its `WaitSplit` and finding count), `slotWait`, `started`, and `settled` (after the store, beside `onSettled`).
    - **Guarded:** every call is wrapped in `try/catch` and its result is ignored. With or without an observer, even a throwing one, every decision, cache answer, detector call and non-`timing` log line is identical. The observer must not call back into the scheduler, set timers or do I/O beyond logging.
    - **`WaitSplit`** comes from the scheduler's own deadlines, measured from the file's last change:
      - `quietMs` (the quiet period);
      - `cooldownMs` (the part of the cooldown after it);
      - `inFlightMs`, time behind the file's own running request (one that settled after the change);
      - `lateMs`, anything left: the extension host ran the wake-up after its deadline, as it can while busy at startup.

      The four parts add up to the time since the last change.

    - **Timing defaults:** chosen from card 15A's measurements: `DEFAULT_QUIET_MS` stays at 3000, and `DEFAULT_COOLDOWN_MS` is lowered from 30 000 to 10 000. The reasons are in `measurements/ba-15a-latency.md`, "Decision": fresh background results, cheap requests (about $0.0067 each), and AI-assisted editing, which writes in long bursts and then waits.

13. **Delivery and labeling hold (card 17, proposed)**:
    - **Delivery**: `SchedulerOptions.onDelivery` gets each successful result, after its store, and each cache hit, as a `DeliveredResult`: workspace, file URI, the analysed content and its hash, detector id and version, findings, and `source` (`'detector'` or `'cache'`). It is guarded like `onSettled`: a throwing listener logs `delivery listener error: …` and changes nothing. Stale successes are delivered too; the reader decides what is current.
    - **Hold**: `holdForLabeling(workspaceId, fileUri)` logs `held for labeling <uri>`. Reports still update the latest and pending snapshots, but nothing starts, and the file holds no wake-up or queue place; `fileState().waitingFor` is `'labeling'`. A running request finishes.
    - **Release**: `releaseFromLabeling` logs `released from labeling <uri>`, restarts the quiet period from the release (Dismiss deletes its text just after), then sends the pending work through rule 2 once. Both calls are idempotent; `dispose` clears every hold.

### Status interface (card 09)

**Proposed (card 09), until PR #12 is approved.** Sources: `src/background/status/*` and `Scheduler.files()` / `onChange()`. These are additions only; no scheduler rule changes.

1. **Read-only**: nothing on the status surface can trigger analysis, change scheduler or cache state, or edit a document. The page has no scripts, forms, inputs or message channel. It is separate from the Accept/Dismiss annotation UI.
2. **`Scheduler.files()`** lists every tracked file, sorted by workspace and URI, as `FileStateView` plus `workspaceId`, `fileUri`, `latest` and `keptUntil`. Expired kept records are dropped first.
   - `latest` is the file's last detector result or cache answer, with its finding count.
   - `latest.current` is decided when read (content and detector version match, and the file is open), so a stale result can never show as current.
3. **`Scheduler.onChange()`** notifies once after each burst of changes, through a microtask, never during one. A change is any logged decision, any close (even with nothing pending), or the removal of an expired kept record, including a removal made while reading `files()` or `fileState()`. A throwing listener is logged as `status listener error: …` and skipped. `dispose()` drops every listener.
4. **Snapshot**: `BackgroundStatus.snapshot()` is deep-frozen metadata. It holds the label ("Sprint 1 mock detector"; **card 14, proposed:** read from a function on every snapshot, so it follows the active detector, e.g. "Claude detector (live calls disabled: …)"), `detector`, `takenAt`, the session counts (`analyses`, `followUps`, `repeats` and the cache's hits, misses and stores) and the rows. Counts reset with each session; cached results persist.
   - `nextChangeAt` is the earliest future eligible time or kept-record expiry, so a page refreshes then without polling.
   - **Card 11 (proposed):** `versionChange` is the session's last detector version change, if any, and `concurrency` is `{ running, limit }`. `subscribe()` also listens to the version tracker. The page adds a "Detector version changed" line, a "Running: n / limit" line, and shows a slot wait as "waiting for a free slot". **Card 14 (proposed):** a skipped latest outcome shows as "skipped: <reason> (vN)", not as a failure.
5. **Live analysis (card 15, proposed)**: in real mode the snapshot has `live`: whether live analysis is enabled, the gate (open, or the reason it is closed, with `pausedUntil` or `resetsAt`), the key state (`present`, `missing` or `invalid`, never the key), and paid analyses and requests in the last 24 h against their limits, with reservations. The page adds "Live analysis: on / off / waiting · <reason> until <time>", advice for a rejected or missing key (fix `.env` and Retry, or switch `technicalcredit.background.detector` to `mock`), an exhausted allowance or an unavailable usage record, and an "API key · Analyses in the last 24 h · Requests" line. Held work shows as "waiting for live analysis", interrupted content as "interrupted · edit the file or run Retry", and a skip for too many types as "too large for live analysis (vN)". `nextChangeAt` includes `pausedUntil` and `resetsAt`, and `subscribe()` also listens to the controller.
6. **Page**: `renderStatusHtml` escapes every value. Its CSP is `default-src 'none'; style-src 'nonce-…'`. The feed renders at most once per 200 ms after changes, and its timers are cleared when the panel or the extension closes. A failed render is reported and skipped.
7. **Labeling (card 17, proposed)**: a file held for pending previews shows as "waiting for labeling to finish".

### Detector version tracking (card 11)

**Proposed (card 11), until its PR is approved.** Source: `src/background/detector/versionTracker.ts`, wired in `backgroundAgent.ts`.

1. **Recorded identity**: `{ detectorId, detectorVersion }` in `context.globalState` under `technicalCredit.activeDetector.v1`, never synced. Anything but two non-empty strings, or a throwing `get`, counts as nothing recorded.
2. **Startup**: `begin()` runs before the startup scan and compares the recorded identity with the detector's. Nothing recorded means `first start`, equal means `unchanged`, and different (rollbacks included) is a `startup` change. After the scan, `startupScheduled(count)` logs one line, for example `detector version changed mock@mock-1 → mock@mock-2 (startup), 3 files scheduled`. The startup count is every loaded supported document the scan forwarded, not only those in a tab, so the line says files rather than open files.
3. **Re-analysis is ordinary work**: the startup scan, or a rescan, submits snapshots. Because a new version makes unchanged content new work (scheduler rule 9), each file goes through the quiet period, cooldown, cache, deduplication and the global limit. The tracker holds no per-file state.
4. **Runtime**: if the detector implements `onVersionChange`, an announcement of a different identity calls `rescan()`, logs `… (runtime), N files scheduled`, records the new identity once the start was confirmed, and notifies listeners. A repeat of the active identity does nothing. A throwing rescan is logged and counts as 0.
5. **Recording**: `confirmStarted()` is the last step of `startBackgroundAgent`, so a start that throws earlier keeps the old identity and the next start detects the change again. A failed write is logged as `detector record failed: …` and never thrown.
6. **No polling**: the tracker sets no timers and makes no network or file access.
7. **Several windows** share the recorded identity, so a second window with the same build reports `unchanged`. The version setting is application-scoped so windows can't disagree about it; each window re-analyses only its own open files, through the shared cache.

### Construct enumeration (card 12)

**Proposed (card 12), until its PR is approved.** Source: `src/context/enumerateConstructs.ts`, over `extractTopLevel` in `src/context/javaParser/index.ts`; tests in `src/test/context/`.

```ts
export type ConstructKind = 'class' | 'interface' | 'enum';
export interface Position {
  readonly line: number;
  readonly column: number;
} // zero-based; UTF-16 columns

export interface ConstructDescriptor {
  readonly kind: ConstructKind;
  readonly name: string | null;
  readonly line: number; // the declaration's start, including annotations; equals context.insertLine
  readonly column: number;
  readonly nameLine: number | null;
  readonly nameColumn: number | null;
  readonly span: { readonly start: Position; readonly end: Position };
  readonly source: string;
  readonly incomplete: boolean; // the declaration has a syntax error; the caller decides
  readonly context: TcContext; // the manual path's shape
}

export type EnumerationResult =
  | {
      readonly ok: true;
      readonly constructs: readonly ConstructDescriptor[];
      readonly hasSyntaxErrors: boolean; // tree.rootNode.hasError; see rule 7
    }
  | { readonly ok: false; readonly reason: 'unavailable' };

export function enumerateConstructs(
  source: string,
  fileName: string,
  languageId: string,
): Promise<EnumerationResult>;
```

1. **Top-level only**: direct `class_declaration`, `interface_declaration` and `enum_declaration` children of the root, in source order. Records, annotation types and top-level `ERROR` nodes are skipped. Nested, local and anonymous types stay in their outer construct's source; nested member types are listed in its `nestedDeclarations`.
2. **One parse**: one `Parser.parse` per call, and the tree is freed afterwards. No trimming or per-construct re-parse, so every position refers to the original text. Columns are UTF-16 code units, as in VS Code.
3. **Manual parity**: for a top-level class or interface, `context` equals `buildContextFromSource` at the name position, serialised identically. `import type` keeps `buildContext.ts` vscode-free. The manual context for every cursor position is pinned by `manualContext.test.ts` snapshots; run them with `--ci` and treat a diff as a regression.
4. **Enums**: a top-level enum gets `constructMetrics.enumMetrics` (constants, implemented interfaces, fields, constructors, method count, nested declarations). Only enumeration adds the key, so manual prompts never gain it. The manual command still does nothing on a top-level enum.
5. **Any input**: an empty or declaration-free file, or a non-Java `languageId`, gives `{ ok: true, constructs: [], hasSyntaxErrors: false }`. A parser that isn't set up, or a parse that fails, gives `unavailable` and one `console.error` without file text. Nothing throws.
6. **Single file**: no imported file is read, no detector or Claude is called, and no prompt changes. Card 14 calls the detector per descriptor and decides what to do with `incomplete` ones.
7. **Syntax errors**: `hasSyntaxErrors` is true when the file has an error or missing token anywhere, including outside every returned construct. While it is set, `constructs` may miss or misplace declarations, so **a construct absent from the list must not be treated as deleted**. Typing `@` above `class Foo {` makes the parser read `@ class` as an annotation and scatter `Foo`'s members over top-level fragments, so `Foo` is missing rather than `incomplete`; a missing `}` in one class pulls the next class inside it. Reconstructing declarations from those fragments was rejected: their source and metrics would be unreliable context. **Card 14 (proposed):** the real detector skips the whole snapshot while the flag is set (`skipped: syntax-errors`), so nothing is analysed, cached or removed, and the cache keeps the last good results. Showing, retaining or removing markers is card 17's. The manual command is unchanged.

### Shared detection service (card 13)

**Proposed (card 13), until its PR is approved.** Source: `src/detection/detectTechnicalCredit.ts` and `src/detection/validateAnswer.ts`; tests in `src/test/detection/`.

```ts
export type ClaudeClient = (
  systemPrompt: string,
  userMessage: string,
  signal: AbortSignal,
) => Promise<unknown>;

export interface DetectionRequest {
  readonly context: TcContext;
  readonly adrs: readonly AdrSummary[];
}

export type DetectionOutcome =
  | { readonly ok: true; readonly findings: readonly TCResult[] }
  | { readonly ok: false; readonly failure: DetectorFailure };

export function detectTechnicalCredit(
  request: DetectionRequest,
  client: ClaudeClient,
  signal: AbortSignal,
): Promise<DetectionOutcome>;
```

1. **One implementation**: the prompts, heuristic calls, ADR matching, answer validation and findings exist only here. The manual command and a future live `Detector` (Task 14) both call it.
2. **Same calls as before card 13**:
   - one call per `HEURISTIC_CATEGORIES` entry, with `SYSTEM_PROMPT + '\n\n' + createHeuristicPrompt(category)` and `createUserPrompt(context)`, all started together;
   - then, when there is at least one candidate and `adrs` is non-empty, one `(ADR_SYSTEM_PROMPT, createAdrUserPrompt(candidate, adrs))` call per candidate.

   The prompts are unchanged (C2).

3. **Fixed order**: findings follow `HEURISTIC_CATEGORIES` order, whatever order the calls finish in. Only candidates are findings, and an empty list is a success. `adr` is present only when ADR matching ran.
4. **Validation**:
   - every heuristic answer needs a boolean `is_tc_candidate`;
   - a candidate also needs a valid `category`, string `benefit` and `conditions`, and string-array `signals`, and its `not_tc_reason` must be a string or null (missing becomes `null`);
   - an ADR answer needs `adr` as a string or null; a top-level `null` answer also means no match.

   These are the cache's read rules. `resolveAdrId` then records the matched ADR's listed id, ignoring whitespace, case and zero padding and accepting a title only when it is that ADR's. An id not among the workspace's ADRs, or shared by several, becomes `null`.

5. **Whole-run failure**: the first call that rejects, or answer that fails validation, ends the run as `failed` with `"<step>: <reason>"`, for example `heuristic "modularity": boom` or `ADR matching for "reusability": …`. The calls still in flight are aborted. A `SyntaxError` becomes "the answer is not valid JSON", because V8's message quotes the answer, so messages never contain file text.
6. **Cancellation**:
   - an already aborted signal makes no call;
   - an abort mid-run settles promptly even if the client ignores the signal, and starts no further call;
   - the outcome is `cancelled`, or `timeout` when the abort reason is a `TimeoutError` (`failureFromAbort`);
   - partial findings are never a success.

   `callClaude`'s own 30 s per-call timeout is not a caller abort, but it rejects with a `TimeoutError` DOMException, so it also gives `timeout`, not `failed`.

7. **Never throws, no UI**: it never rejects, imports `vscode`, reads the editor, workspace or file system, shows notifications, or edits documents.
8. **Injected client**: only composition roots bind the real `callClaude` (`registry.ts`). Offline tests use a fake client and never load `@/utils/claude`.
9. **No caching or versioning here**: the manual command calls the service directly, with no cache lookup, scheduler, quiet period or cooldown. The background `Detector` wrapper (card 14, `RealDetector`) owns versioning, and the scheduler owns caching. Its `version` covers the prompts, model and these validation rules (see "Real background detector (card 14)"). **Card 14 (proposed):** `DetectionOutcome`'s failure is `DetectionFailure`, card 10's `DetectorFailure` without `skipped`, so the manual command never sees a skip.

### Real background detector (card 14)

**Proposed (card 14), until its PR is approved.** Sources: `src/background/detector/realDetector.ts`, `backgroundDetector.ts` and `fingerprint.ts`, and `src/utils/claudeConfig.ts`, wired in `backgroundAgent.ts`. Tests: `src/test/background/realDetector.test.ts`, `realDetectorSyntax.test.ts`, `backgroundDetector.test.ts`, `fingerprint.test.ts`, `skippedOutcome.test.ts` and `src/test/detection/backgroundParity.test.ts`.

1. **One analysis per snapshot**: `RealDetector` (id `claude`) enumerates the snapshot once (card 12).
   - A parser that is unavailable gives `failed`.
   - A syntax error anywhere gives `skipped: syntax-errors`, before any call, ADR read or timer.
   - No types gives an empty success with no call.
2. **Every top-level type, one at a time**: each class, interface and enum is analysed in source order through `detectTechnicalCredit`, with the descriptor's context built from the original full text. Inner classes are analysed only inside their outer type. Each finding's `line` is its type's 0-based declaration line, annotations included.
3. **All or nothing**: the first type that fails, times out or is cancelled ends the file with that outcome, and no later type starts. Only a complete run is `ok`, so a partial file is never cached.
4. **Bounded**: every call receives `AbortSignal.any([schedulerSignal, fileTimer])`. The file timer runs on the injected clock for `min(60 s × types, 5 min)` (`fileTimeoutMs`) and aborts with a `TimeoutError`, so the outcome is `timeout`. A scheduler abort is `cancelled`, including one that arrives as the last answers do.
5. **Version**: `fp-` plus 16 hex characters of SHA-256 over the model, max tokens, priming turns, the system prompt, every heuristic prompt in order, the user and ADR prompts rendered for fixed samples, and `DETECTION_LOGIC_REVISION`. Timing is excluded.
   - Bump the revision when answer validation, the service's calls or the adapter's type selection change findings.
   - A Jest snapshot of the current fingerprint fails on any change, so a reviewer acknowledges each cache invalidation.
6. **One detector for the scheduler**: `BackgroundDetector` (id `technicalcredit`) delegates by mode, `mock` or `real`.
   - Its version is `<inner id>:<inner version>`, for example `mock:mock-1` or `claude:fp-…`.
   - `setMode` announces a changed version through `onVersionChange`, and it re-announces the mock's own changes in mock mode. A switch is therefore an ordinary card 11 change: a rescan, and results never cross.
   - Outputs carry its id and the version captured when the call started.
7. **Live-call gate**: real-mode calls ask `liveCalls()` each time, and a closed gate gives `skipped: live-disabled` with no delegate call. Until card 15, `backgroundAgent.ts` binds a gate that is always closed ("live background analysis waits for card 15"), logged once whenever real mode is selected, so real mode makes no Claude call. **Card 15 (proposed):** the gate is now `LiveController.gate()` (see "Live usage controls (card 15)"); the skip stays as a backstop for a gate that closes between admission and the call.
8. **Setting**: `technicalcredit.background.detector` is `mock` (the default) or `real`, with application scope like the mock version setting. An invalid value is logged as `detector mode setting ignored: …`, and `mock` is used. A change switches mode at runtime.
9. **Composition only**: the detectors never import `vscode`, the manual command or the labeling UI. `backgroundAgent.ts` binds `callClaude`, reads ADRs with `findAdrs` from the first workspace folder as the manual command does (cached until a `docs` folder changes), and passes `Uri.fsPath` as the file name, like the manual command's `document.fileName`.
10. **First start after upgrade**: the recorded identity moves from `mock@mock-1` to `technicalcredit@mock:mock-1`, so the tracker logs one startup change and the open files are analysed once more under the new identity.

### Request timeline and live measurement (card 15A)

**Proposed (card 15A), until its PR is approved.** Sources: `src/background/scheduler/timeline.ts` and `src/measurement/*`. Tests: `src/test/background/schedulerObserver.test.ts`, `timeline.test.ts`, and `src/test/measurement/*`. Evidence: `measurements/`.

1. **Timeline**: `backgroundAgent.ts` binds a `RequestTimeline` as the scheduler's observer in both mock and real mode. Detector and slot times use `performance.now()`, so a wall-clock jump can't distort them. It logs one line per request or cache hit, with no file text:
   ```
   timing #<n> v<ver> <id>@<version> wait quiet=<ms> cooldown=<ms> inflight=<ms> late=<ms> slot=<ms> detector=<ms> outcome=<done|failed|timeout|cancelled|skipped:<reason>> [findings=<n>] delivery=n/a <uri>
   timing hit v<ver> <id>@<version> wait quiet=<ms> cooldown=<ms> inflight=<ms> late=<ms> slot=0 detector=0 outcome=hit findings=<n> delivery=n/a <uri>
   ```
   `delivery` stays `n/a`: card 17 delivers results but does not time when a hint is drawn. The timeline keeps the last 200 records.
2. **Replay**: `src/measurement/replay.ts` runs the real scheduler on a discrete-event clock over 5 edit traces (timings only; one recorded from a real F5 session).
   - **Grid:** quiet ∈ {1, 2, 3, 5} s × cooldown ∈ {0, 10, 30, 60} s × the measured detector times.
   - **Measures:** calls, stale results, time to a current result, and waiting.
   - **The table** is `measurements/ba-15a-replay.json`. It is regenerated with `UPDATE_REPLAY=1`, a test compares it byte for byte, and it is excluded from Prettier.
3. **Live sample**: `npm run measure:live` (an esbuild bundle, then `node`, like `npm run opro`).
   - **When it runs:** only with `TC_LIVE_MEASURE=1` and a `TC_LIVE_BUDGET` of 1–56, and only after the person paying approves that run.
   - **What it drives:** the real scheduler (quiet 0, cooldown 0, 1 slot) and `RealDetector` with no ADRs, over 4 fixtures with 1, 1, 2 and 3 types. Each run's content is distinct.
   - **The budget** (at most 4 analyses and 56 requests) is checked before each run and is a hard cap in the client wrapper.
   - **It stops on:** the budget, HTTP 429 (no retry), an unexpected request count, or 2 failures in a row.
   - **What it writes:** `measurements/ba-15a-live-runs.json`, metadata only.
   - **Isolation:** it never touches the extension's live-call gate. `isolation.test.ts` checks that nothing reachable from `src/extension.ts` imports `src/measurement/`.
4. **`callClaude(systemPrompt, userMessage, signal?, onUsage?)`**: the optional `onUsage` hears each response's token counts before its answer is parsed. Existing callers are unchanged.
5. **Result**:
   - **The live sample (2026-11-28):** 4 runs and 56 requests, with detector time 8.6–22.5 s per file (median 12.6 s), about 8 s per type.
   - **After review (2026-11-29):** a cooldown study measured the time from a pause in editing to a current result, and a live trace run (48 requests) matched it within 0.8 s.
   - **Decision:** a 3 s quiet period and a **10 s cooldown** (rule 10). The reasons are in the report's "Decision" section. Real background analysis still waits for card 15's usage limits.

### Live usage controls (card 15)

**Proposed (card 15), until its PR is approved; reworked after both PR #21 reviews.** Sources: `src/background/live/*`, `src/utils/claudeErrors.ts`, `src/utils/apiKey.ts`, the scheduler's admission and kept work, the detectors' `maxTypes`, `liveSession` and `cancelLive`, and `src/measurement/liveControls*.ts`. Tests: `src/test/background/liveController.test.ts`, `quotaLedger.test.ts`, `liveAdmission.test.ts`, the extended `backgroundDetector`, `realDetector` and `status` tests, `src/test/claudeErrors.test.ts`, `src/test/apiKey.test.ts` and `src/test/measurement/liveControls.test.ts`.

1. **Off by default**: live analysis needs **Technical Credit: Enable Live Background Analysis**, stored in `workspaceState` (`technicalCredit.liveAnalysis.enabled`), never in settings, so a repository can't switch it on. **Disable** acts synchronously before anything is saved: it closes the gate in memory (`LiveController.disable()`), marks running work interrupted, and cancels only the analyses that started in real mode (`BackgroundDetector.cancelLive()`); then it saves `false`. Enable likewise opens the gate in memory first (`enable()`). The extension doesn't run in Restricted Mode, and the gate checks `workspace.isTrusted` as a backstop.
2. **The gate** is open only when none of these applies, checked in this order: `off`, `untrusted`, `credential-missing`, `credential-invalid` (a 401 or 403), `allowance-exhausted` (a billing error), `paused` (a rate limit), `quota-unavailable` (the usage record can't be read or saved), `limit`. It is decided when read.
3. **Admission**: the scheduler admits a real-mode call only through `modeAdmission`; mock mode is always admitted. Held work keeps only its latest content, has no timer, and drains when the gate opens (scheduler rule 11).
4. **Usage limit: paid attempts**. At most **400 paid analysis attempts** per rolling 24 h per machine, and separately at most **3,200 requests**. An attempt is counted when it sends its first request, whether it later succeeds, fails or is cancelled; cache hits and skips that send nothing cost no attempt. A retry that sends requests is another attempt.
5. **Atomic across windows**: the record is one JSON file, `live-quota.json` in the extension's global storage, shared by every window of the user on the machine (`FileQuotaStore`). `BackgroundDetector` asks `LiveController.begin()` before a real analysis: one transaction checks both limits and records a reservation of one attempt and 48 requests (3 types × 16), so an admitted analysis can't run out of budget part-way and two windows can't both take the last slot. `begin()` captures the gate's closure count before admission and checks the gate again after it; if the gate closed meanwhile, it releases the unused reservation and starts nothing (the scheduler keeps the content). Each request is recorded against its reservation, and only while the reservation exists and has allowance left; a released or expired reservation records nothing and the request isn't sent (the session counts as interrupted). Every recorded request renews the reservation's 10-minute lease; one left unrenewed (its window died) expires.
6. **Fails closed, with owned locks**: every change holds an exclusive lock file naming its owner (host, process id, random token) and is written by rename. Ownership is checked against the token before writing and before removing the lock, so a window that lost its lock never overwrites a newer record or removes another's lock (`usage record lock lost`). A lock this window created but couldn't fill in is removed at once. Another window's lock is broken only when its owner is provably gone: a process on this host that no longer runs, or an unreadable lock older than 60 s. A live owner's lock is never broken, whatever its age or the clock; others wait 2 s and fail closed. An unreadable, foreign or corrupt record is never taken as empty, and a lock that can't be had or a write that fails is a failure too. The gate closes as `quota-unavailable`, no paid call is made, and a probe re-checks every 30 s (and on **Retry**); it reopens only when the record can be read, locked and saved. A request that can't be recorded is not sent.
7. **Clock set back**: entries dated in the future are rebased to now and saved, so a backward clock change can't keep the window blocked for days. A cached view of the record is reused only for a non-negative age under 2 s, so a running window reads the record again as soon as its clock moves back.
8. **Every request counts**: the background binds `callClaude(…, { maxRetries: 0 })`, so the SDK's automatic retries are off. The manual command keeps the SDK default and is not counted.
9. **Errors**: `classifyClaudeError` maps 401/403 to `auth`, 429 to `rate-limit` (with `retry-after-ms` or `retry-after` seconds, capped at 60 s), a billing error or a 400 about the credit balance to `allowance`, and other API errors to `other`. `auth` closes the gate until **Retry**; requests already in flight may still be sent, but no later request or analysis starts. `rate-limit` pauses for the suggested wait or 30 s, at most 60 s, then reopens by itself. `allowance` closes it until **Retry**. `other` changes nothing. None retries the request.
10. **Interrupted work**: when the gate closes during an analysis (Disable, `auth`, `rate-limit`, `allowance`, a usage record that can't be saved, or an expired reservation), the background detector marks the failure `gateClosed`. Recording a request can wait on the lock, so the gate and the abort signal are checked again right before the request is sent; a request recorded but then not sent stays counted (an overcount, never an undercount). The scheduler keeps the content and retries it once when the gate reopens (Enable, the pause ending, or Retry). If that retry is interrupted too, it waits for a new edit or an explicit Enable or Retry; it never loops.
11. **The key**: `.env` takes precedence over the shell for `ANTHROPIC_API_KEY`; the shell's key is used only when `.env` has none. **Retry** re-resolves both, so a key removed from `.env` isn't kept.
12. **One timer**: the controller holds at most one timer: the end of a pause, the reset of the limit, or the 30 s re-check.
13. **Per-analysis cap**: `RealDetector`'s `maxTypes` (the composition root passes `MAX_LIVE_TYPES`, 3) skips a file with more top-level types as `skipped: too-many-types`, before any ADR read, timer or request, so it costs no attempt.
14. **Live smoke check**: `npm run measure:live-controls`, only with `TC_LIVE_MEASURE=1`, a `TC_LIVE_BUDGET` of 8–24 and approval. Through the real background detector with an attempt limit of 1, it checks that a 4-type file is skipped for free, sends one 1-type analysis (8 requests), and checks that a further analysis is refused by the used-up attempt. It stops on a 429 without retrying. Without a key it sends nothing and says so. It writes `measurements/ba-15-live-controls.json`, metadata only.

### Background suggestions (card 17)

**Proposed (card 17), until its PR is approved.** Sources: `src/background/suggestions/*`, `src/comment/pendingPreviews.ts`, `src/comment/pendingAnnotation.ts`, `src/comment/suggestionLens.ts`, the scheduler's delivery and labeling hold (rule 13), and the wiring in `backgroundAgent.ts`. Tests: `src/test/background/labelingHold.test.ts`, `suggestionStore.test.ts`, `suggestionFlow.test.ts` and `typeKeys.test.ts`, `src/test/comment/pendingPreviews.test.ts`, and the extended `status` test. Constitution principle IX: suggestions are passive and current.

1. **One delivery boundary**: fresh results and cache hits both reach `SuggestionStore.deliver` through the scheduler's `onDelivery`. Nothing is decided on arrival: a stale result is delivered too, and is simply never read as current. The store keeps only the latest delivery per file, and never its content. An empty result shows nothing.
2. **Current twice (US-09)**: every read compares the stored hash and detector version with the open document's current hash and the active detector version; a mismatch returns nothing, whether the result came fresh or from the cache. A click checks again (`forPreview`) right before previewing. If the suggestion is no longer current, nothing opens and the hint clears on the next refresh. Closing a file forgets its result, and a version switch redraws every hint.
3. **Passive hints**: `SuggestionLens` draws one "TC suggestion available" CodeLens per type line with current findings, in Java files only, and never edits. A click runs the hidden `technicalcredit.previewBackgroundSuggestion`, which formats each finding with `formatTCComment` as the manual command does, and calls `PendingAnnotation.previewAll` for that editor. Accept and Dismiss are the existing commands.
4. **Previews per file**: `PendingPreviews` (vscode-free) owns the pending items, each with the text inserted for it. `previewAll` replaces only the target file's earlier previews (outcome `replaced`), and Dismiss deletes only its own lines, so previews in other files, and several findings in one file, keep correct ranges and CodeLenses. **PR #22 reviews:** a preview's range follows the document's own edits (`applyChanges`, fed from `onDidChangeTextDocument`'s content changes). An edit wholly above it moves it, and an edit that touches it (an Undo, say) drops it as `invalidated`. It is never re-attached by searching for its text, which could find an identical block the engineer kept. Closing a document drops its previews the same way. Either releases the hold and marks nothing handled. Before any delete, the preview's exact text must still be on its tracked lines (`verify`, `previewIntact`), the final guard. While `previewAll` replaces a file's previews, `beginReplace`/`endReplace` keep the file reported as pending from the first deletion to the last registration, failures included, so the labeling hold never lapses on half-replaced content. The manual command is otherwise unchanged and still bypasses the background cache and scheduler.
5. **No feedback loop**: while a file has pending previews, the scheduler holds it (rule 13) and its hints are hidden, so the edits made by a preview, Accept or Dismiss aren't analysed one by one. Once the last is resolved, the latest content is analysed once, through the usual quiet period, cooldown, cache and admission. Dismissing back to content already analysed is a cache hit.
6. **Handled findings**: Accept or Dismiss marks the finding handled by file, type identity and category, for the session. It isn't offered again until that type's code changes. **PR #22 review:** labeling text (a `@TechnicalCredit({ … })` block and the mock marker line) is blanked before parsing, keeping line numbers, so an accepted annotation neither breaks the parse nor enters the type's key. The key is the SHA-256 of the top-level type's source span (card 12), ignoring blank lines and indentation, so comment lines above it and edits to other types keep it. The type's line key (a hash of its declaration line's text) is recorded too, so a syntax error elsewhere, which leaves only line keys, doesn't bring a handled finding back. Nested types use the line key (known issue 38). A `replaced` or `invalidated` preview is not a decision and marks nothing. The hint layer's per-version hash memo forgets a document when it closes (`DocumentHashes`), so a reopened document with a reused version number is hashed again.
7. **Mock is marked**: results whose detector version starts `mock:` show "Mock suggestion (not real TC advice)", and each previewed comment starts with `// Mock suggestion: not real Technical Credit advice`, which Dismiss removes with it.
8. **Core stays vscode-free**: the store, type keys, presenter and pending-preview model import neither `vscode` nor the SDK. Only `SuggestionLens`, `PendingAnnotation` and the composition root use the editor.

### Workspace import index (card 19)

**Proposed (card 19), until its PR is approved.** Sources: `src/background/imports/*` (`types.ts`, `skipRules.ts`, `resolveImports.ts`, `workspaceIndex.ts`, `workspaceWatcher.ts`), `src/background/events/fanOutSink.ts`, `extractOutline` in `src/context/javaParser/index.ts` with `outline.ts`, and the wiring in `backgroundAgent.ts`. Tests: `src/test/context/outline.test.ts`, and `importResolution`, `workspaceIndex`, `indexUpdates`, `indexSyntaxErrors`, `indexBounds`, `indexQuiet`, `indexScale` and `fanOutSink` under `src/test/background/`. Constitution principle XI: the index discovers and never analyses. It is MFTC-19, the first card of the one-hop dependency stretch goal (MFTC-19 to MFTC-24).

```ts
export type ReasonKind =
  | 'wildcard'
  | 'static'
  | 'external'
  | 'unresolved'
  | 'ambiguous'
  | 'self';

export interface Resolution {
  readonly name: string; // dotted, as written
  readonly line: number; // zero-based, in the importing file's text
  readonly outcome: 'resolved' | ReasonKind;
  readonly target: string | null; // URI when resolved
  readonly candidates: readonly string[]; // sorted URIs when ambiguous
}

export class WorkspaceIndex implements SnapshotSink {
  constructor(options: WorkspaceIndexOptions); // reader, outline, hash, now, log; maxFileBytes and maxFiles for tests
  submit(snapshot: FileSnapshot): void; // SnapshotSink: synchronous, never throws
  closed(notice: FileClosedNotice): void;
  folderScanned(
    workspaceId: string,
    uris: readonly string[],
    truncated: boolean,
  ): void; // from the watcher
  fileCreated(workspaceId: string, uri: string): void;
  fileChanged(uri: string): void;
  removed(uriOrFolderPrefix: string): void;
  folderRemoved(workspaceId: string): void; // cancels its queued and in-flight work (rule 11)
  folderAdded(workspaceId: string): void; // accepts the folder's scans and creations again
  resolutionOf(uri: string): ResolutionView | undefined; // { uri, complete, resolutions }, open files only
  importersOf(uri: string): ImportersView; // { uri, complete, importers }: sorted open importers
  entryOf(uri: string): IndexEntry | undefined; // metadata only: package, declarations, imports, contentHash
  status(): IndexStatus; // { complete, indexed, open, skipped: { excluded, tooLarge, fileLimit, unreadable }, parses }
  onDidChange(listener: (change: IndexChange) => void): () => void; // { resolutionsChanged, importersChanged }
  settled(): Promise<void>; // tests await this instead of a timer
  dispose(): void;
}
```

1. **Discovery only**: the index never calls a detector, the result cache, the scheduler or the live gate, and changes no detector input or version. Nothing is shown, opened or edited in any file. `indexQuiet.test.ts` checks the import graph of every core file. Acting on `onDidChange` is MFTC-22's job, and dependency content reaches the detector only once MFTC-21's identity covers it.
2. **Explicit, one hop**: only single-type imports resolve. In order: `static` (a static wildcard too), `wildcard`, an exact top-level qualified name, else the longest prefix that is one (a member-type import, `p.Outer.Inner` → `Outer`'s file), else `unresolved` when some prefix is a declared package, else `external`. One match resolves, or is `self` when it is the importing file; several are `ambiguous`, with sorted candidates (a duplicate in one file counts twice). B's own imports are never followed.
3. **Declarations decide**: a match is a parsed `package` plus a top-level `class`, `interface`, `enum`, `record` or `@interface` name, never a path. Records and annotation types count for resolution only; construct enumeration is unchanged. Default-package types are never matched.
4. **Latest content**: an open document is indexed from its latest snapshot, unsaved edits included. Disk changes to an open file are ignored, and a close re-reads the file from disk (or drops it, in a skipped folder). Every event bumps the file's generation, and a parse applies only if its generation is still the latest, so a late parse never overwrites a newer entry.
5. **Syntax errors**: a parse with errors adds the complete imports and declarations it shows and removes nothing; only a clean parse, a removal or a close removes one. Unsaved text is never carried into the disk entry. The content hash always describes the latest text.
6. **Incremental, no timers**: one parse per changed file, and a repeat (an unchanged save or activate) costs a hash, not a parse. A single-flight drain applies the latest pending work per file, live events before the scan, and stops when nothing is left. There is no `setTimeout`, no polling and no per-file job, so an idle index holds nothing. After each applied update every open file is re-resolved (open files are few and lookups are O(1)), which keeps the reverse relation equal to the forward resolutions by construction.
7. **Bounds**: folders named `.git`, `node_modules`, `target`, `build`, `out`, `bin`, `.gradle`, `.idea` or `.vscode` at any depth, plus VS Code's `files.exclude`; `.gitignore` is not read. Files over 512 KB (on disk, or as UTF-8 for an open document) aren't parsed. Disk discovery stops at 20,000 files; open documents don't count. Skipped files are counted by reason, and a bound hit or a disposal mid-scan leaves `complete: false`. An open document in a skipped folder is indexed while open. The bounds are constants in `skipRules.ts`.
8. **Scope**: only `file`-scheme Java files inside a workspace folder. A file outside every folder (`NO_WORKSPACE_ID`) is neither indexed nor resolved. A window without a workspace folder has nothing to scan and never logs `index ready`.
9. **Metadata only**: entries hold outlines, URIs and SHA-256 hashes, never text, and nothing is persisted. Log lines: one `index ready: <n> files, skipped excluded=… too-large=… file-limit=… unreadable=…, <m> open` when a scan finishes (with `incomplete` if it isn't), then one `index <uri>: <n> resolved, <reason>=<n>…` for each file already open, and afterwards one whenever an open file's counts change. Nothing per file is written during the scan, while answers are still provisional. Imported names stay in the in-memory diagnostics.
10. **Isolation**: every event method is synchronous and never throws; a failed update logs `index update failed for <uri>` and the drain continues. A throwing `onDidChange` listener is caught and doesn't affect the others.
11. **Workspace folders** (PR #26 review): `folderRemoved` removes every file from the folder, open ones included, and drops its queued scan items. It bumps the generation of every known file under it, so a read or parse already in flight is discarded, and it releases the folder's share of the 20,000-file bound, skipped files included. Until `folderAdded`, a late `folderScanned` or `fileCreated` for the folder is ignored, so a `findFiles` that finishes after the removal can't bring it back. `complete` is derived from live state (no folder's last scan truncated, no file currently skipped for the file-count bound), so a removed folder's bound hits stop counting as soon as it goes. Each file is owned by the innermost workspace folder that reported it, because VS Code allows nested folders and a parent's scan lists the child's files too; removing a parent never touches files a nested folder that stays open owns, nor their skip records or bound share. Removing a nested folder hands each of its files to the innermost remaining folder whose own discovery reported it (`findFiles` applies that folder's `files.exclude`), keeping the entry and its bound share, unless that folder's skip list excludes it. A file no remaining folder reported leaves the index, counted `excluded` when a remaining folder contains it; an open file stays, with the innermost folder containing it. An entry's workspace id always equals its owner: a change of owner on unchanged text updates it without a re-read or parse. A delete (`removed`) also clears the records of files that were only skipped, so a deleted file the bound kept out no longer counts against completeness.

**Watcher adapter** (`workspaceWatcher.ts`, the card's only module importing `vscode`): every workspace folder is listed with `findFiles(RelativePattern(folder, '**/*.java'), undefined, 20001)` (`undefined` applies `files.exclude`) before any is reported, so the index can't call itself complete early. One `createFileSystemWatcher('**/*')`: a created `.java` file is checked with a one-file `findFiles` in every workspace folder that contains it, and each folder that finds it reports it, so each folder's own `files.exclude` decides; a created folder (a move reports one event) is scanned with `findFiles` under it; a `.java` change goes to `fileChanged`; every delete goes to `removed`, by prefix, because a deleted folder arrives as one event. `onDidChangeWorkspaceFolders` calls `folderRemoved` for removed folders, then `folderAdded` and a scan for added ones. The disk reader uses `workspace.fs`. The watcher and the index are disposed through `context.subscriptions`, before the output channel.

**Verification (card 19).** Every acceptance scenario of the card's spec maps to a named offline test. On 2026-12-01 `npm test` ran 58 suites and 996 tests; card 18's 49 suites and 916 tests are unchanged. SC-007: `npx jest src/test/background/indexScale.test.ts` scans 1,000 in-memory files through the real parser in about 100 ms (98–104 ms over three runs on a team Windows laptop); real disk reads come on top and aren't measured. **Extension Host check (F5)**, demo evidence only (constitution X): with `src/test` as the workspace, open `src/test/background/fixtures/e2e/MultiType.java`. The channel shows `index ready: 56 files, skipped excluded=0 too-large=0 file-limit=0 unreadable=0, …` and then `index …/MultiType.java: 0 resolved, external=2` (its two `java.util` imports), right after the ready line if the file was already open, or as it opens. The scheduler's lines are unchanged. Recorded 2026-12-01 (UTC), both cases passed. Opened after the scan: `index ready` 3 s after activation and the file's line 2 ms after its `open` line. Open at launch: `index ready` 4.8 s after activation with the file's line in the same millisecond, and no further index line on a later unchanged `activate`. In both, the scheduler showed `cache hit 2 findings` as before. A first launch of a fresh host took 15 s to `index ready`, which a reload brought to 3 s, so that was host startup.

## Live integration outline

Written on card 10. **None of this is built in Sprint 1.** **Card 17 (proposed)** builds the delivery and the stale-result guard below; see [Background suggestions (card 17)](#background-suggestions-card-17). It records how background findings will reach users, and what must be true before a live detector replaces the mock.

### Delivery through the labeling UI

**Recommended.** The Background Agent never inserts text on its own:

1. When the visible document has a valid cached result with findings, and that result's `contentHash` equals the document's **current** hash, show a "TC suggestion available" CodeLens on each finding's `line`.
2. Clicking it calls the existing `PendingAnnotation.previewAll` for that file. The edit is then user-initiated, so the current Accept/Dismiss flow is reused unchanged.

**Alternatives considered:**

- **Diagnostics in the Problems panel**: makes no edits, but is a different UI from the team's labeling flow.
- **Decorations**: noisy, and offers no Accept/Dismiss.

**Gap fixed on card 17 (proposed):** `previewAll` called `dismissAll()` across **all** files, so previewing one background suggestion would have discarded pending previews in other files. It now replaces only the target file's previews.

### Stale-result guard (US-09)

**A prerequisite for live integration.** A result produced for one version of a file must never be shown, or cached as current, against a different version.

- The scheduler marks a result stale when a newer snapshot of the same file arrived while the detector was running, or the file was closed (card 08: `result stale`, `eligible: false` in `onSettled`). A stale result may be cached, because it is correct for its own content, but must never be shown.
- The display layer re-checks `contentHash` against the document immediately before showing a suggestion.
- **Built on card 17 (proposed):** every read, and every click right before its preview, compares both the content hash and the detector version with the document and the active detector, so a stale result is never shown, even from the cache.

With the mock this is harmless. With a live detector taking seconds per call, it is the difference between a correct and a misplaced annotation.

### Construct selection

**Open decision.** The live pipeline is construct-level: `buildContextFromSource` needs an anchor line and column. The agent analyses whole files, so a live detector must choose which constructs in a file to analyse.

| Option | Approach                                                                                              | Trade-off                                                                        |
| ------ | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| (a)    | Analyse every top-level class or interface, calling `buildContextFromSource` at each declaration line | Simplest, and reuses everything; costs 8 live calls per construct                |
| (b)    | Analyse only the constructs whose text changed since the last cached result                           | Far fewer calls; needs a per-construct hash on top of the file hash              |
| (c)    | One whole-file prompt                                                                                 | Fewest calls; needs new prompts, which conflicts with C2 (OPRO-tuned heuristics) |

**Recommendation:** (a) for the first live version, then (b) once call volume matters.

**Card 12 (proposed)** provides (a)'s input: `enumerateConstructs` returns every top-level class, interface and enum with its context from one parse, so no anchor or per-construct parse is needed (see "Construct enumeration (card 12)"). **Card 14 (proposed)** calls the detector for each of them, one at a time (see "Real background detector (card 14)").

## Card mapping

Every Sprint 1 card from 02 to 10, and Sprint 2's cards 11, 12, 13, 14, 15, 15A, 16A, 17 and 18, and the stretch goal's card 19 (MFTC-19), maps to at least one integration point and at least one proposed module.

| Card                                                               | Integration points                                                                                                                                                                    | Proposed modules                                                                                                                                                                                                                                          |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 02 · Java File Event Monitoring                                    | Command registry (listeners registered as disposables)                                                                                                                                | `events/fileEventMonitor.ts`, `backgroundAgent.ts`                                                                                                                                                                                                        |
| 03 · Asynchronous Mock Detector                                    | Context building (shape it must stay compatible with)                                                                                                                                 | `detector/mockDetector.ts`                                                                                                                                                                                                                                |
| 04 · SHA-256 Persistent Result Cache                               | Command registry (extension storage from `context`)                                                                                                                                   | `cache/resultCache.ts`, `backgroundAgent.ts`                                                                                                                                                                                                              |
| 05 · Event Coalescing                                              | Command registry (via the composition root)                                                                                                                                           | `scheduler/scheduler.ts` (extends card 08's scheduler)                                                                                                                                                                                                    |
| 06 · Per-file Debounce                                             | Command registry (timers disposed on deactivation)                                                                                                                                    | `scheduler/scheduler.ts`, `scheduler/clock.ts`                                                                                                                                                                                                            |
| 07 · Per-file Cooldown                                             | Command registry (timers disposed on deactivation)                                                                                                                                    | `scheduler/scheduler.ts`, `scheduler/clock.ts`                                                                                                                                                                                                            |
| 08 · In-flight Deduplication                                       | Command registry (via the composition root)                                                                                                                                           | `scheduler/scheduler.ts`, `backgroundAgent.ts`                                                                                                                                                                                                            |
| 09 · Auto Save / Restart Tests & Demo                              | Command registry (the status command; agent is re-created on each Extension Host restart)                                                                                             | `status/*`, `test/background/functional.test.ts`, `test/background/status.test.ts`                                                                                                                                                                        |
| 10 · Shared Detector Interface                                     | Analysis flow; Context building; Pending-annotation display                                                                                                                           | `detector/detector.ts`, `backgroundAgent.ts`                                                                                                                                                                                                              |
| 11 · Detector Version Change & Open-file Re-analysis               | Command registry (the setting listener and the recorded identity in `globalState`)                                                                                                    | `detector/versionTracker.ts`, `detector/*`, `events/*`, `scheduler/scheduler.ts`, `status/*`, `backgroundAgent.ts`                                                                                                                                        |
| 12 · Tree-sitter Single-file Construct Enumeration                 | Context building (one parse per file; the manual path unchanged)                                                                                                                      | `context/enumerateConstructs.ts`, `context/javaParser/*`, `context/buildContext.ts`                                                                                                                                                                       |
| 13 · Decouple Manual Detection from Labeling UI                    | Analysis flow; Command registry (binds `callClaude`)                                                                                                                                  | `detection/*`, `analyse.ts`, `registry.ts`, `utils/claude.ts`                                                                                                                                                                                             |
| 14 · Reuse Real Detector in Background Agent                       | Analysis flow (the same detection core); Command registry (the detector setting; binds `callClaude`)                                                                                  | `detector/realDetector.ts`, `detector/backgroundDetector.ts`, `detector/fingerprint.ts`, `scheduler/scheduler.ts`, `status/*`, `backgroundAgent.ts`, `utils/claudeConfig.ts`                                                                              |
| 15 · Control Live Claude API Usage                                 | Command registry (enable, disable and retry commands; trust listener; `workspaceState` and `globalState`); Analysis flow (`callClaude` without SDK retries)                           | `live/*`, `utils/claudeErrors.ts`, `scheduler/scheduler.ts` (admission), `detector/realDetector.ts` (`maxTypes`), `detector/backgroundDetector.ts` (`liveSession`), `status/*`, `measurement/liveControls*.ts`                                            |
| 15A · Measure Live Background Analysis Latency and Tune Timing     | Command registry (the timeline bound in the composition root); Analysis flow (`callClaude`'s `onUsage`)                                                                               | `scheduler/timeline.ts`, `scheduler/scheduler.ts`, `backgroundAgent.ts`, `src/measurement/*`, `utils/claude.ts`                                                                                                                                           |
| 16A · Bounded Four-result Persistent Cache                         | Command registry (storage from `context.globalState`)                                                                                                                                 | `cache/resultCache.ts`, `scheduler/scheduler.ts`                                                                                                                                                                                                          |
| 17 · Deliver Background Findings in Existing Labeling UI           | Pending-annotation display (per-file previews, outcomes); Command registry (the hidden preview command, the CodeLens provider and listeners)                                          | `suggestions/*`, `scheduler/scheduler.ts` (delivery, hold), `status/statusView.ts`, `backgroundAgent.ts`, `comment/pendingPreviews.ts`, `comment/pendingAnnotation.ts`, `comment/suggestionLens.ts`                                                       |
| 18 · End-to-end Interactive Integration and Regression Tests       | Command registry (the composition root now calls `assembleBackground`); Analysis flow (the manual path, proven unchanged)                                                             | `assembly.ts`, `backgroundAgent.ts`, `test/background/endToEnd*.test.ts`, `test/offlineGuard.test.ts`, `package.json` and `jest.live.config.js` (test commands)                                                                                           |
| 19 · Workspace Java Index and Explicit Import Resolution (MFTC-19) | Command registry (the index, fan-out sink and workspace watcher bound in the composition root); Context building (one parse per file via `extractOutline`; the manual path unchanged) | `background/imports/*`, `events/fanOutSink.ts`, `context/javaParser/outline.ts`, `backgroundAgent.ts`, `test/background/index*.test.ts`, `test/background/importResolution.test.ts`, `test/background/fanOutSink.test.ts`, `test/context/outline.test.ts` |

## Known issues & follow-ups

Found during the card 01 review. Only item 1 was fixed on this card; the rest are recorded for follow-up tickets.

| #   | Issue                                                                                                                                                                                                                                                                                                                                            | Status / proposed follow-up                                                                                                                                                                                                                                                                                                                   |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `compile` and `package` called `npm run lint`, which doesn't exist (the script is `lint:check`), so `npm run compile` failed after the type check.                                                                                                                                                                                               | **Fixed on this card**: both now call `lint:check`.                                                                                                                                                                                                                                                                                           |
| 2   | F5 fails on a clean machine with `Invalid problemMatcher reference: $esbuild-watch`, because the recommended esbuild Problem Matchers extension isn't installed. After that failed attempt, the `watch` task keeps running, so the next F5 silently waits on it.                                                                                 | Documented under [Build & launch](#build--launch). Optionally, have the README setup steps mention installing the recommended extensions.                                                                                                                                                                                                     |
| 17  | dotenv 17 prints `injected env (N) from …\.env` to the debug console on every activation (from `src/utils/claude.ts`).                                                                                                                                                                                                                           | Not fixed. Pass `quiet: true` to `dotenv.config` if the noise matters.                                                                                                                                                                                                                                                                        |
| 18  | `package.json` has no `publisher` field, so the extension id is `undefined_publisher.technicalcredit`. F5 works, but `vsce package` requires a publisher.                                                                                                                                                                                        | Not fixed. Add a `publisher` before packaging.                                                                                                                                                                                                                                                                                                |
| 19  | 43 of the 45 Java fixtures under `src/test/{behavioral,creational,structural}/{positive,negative}/` are empty placeholders (0 bytes, added in "TC-8 new test files created"). Only `src/test/creational/prototype/Positive.java` and `Negative.java` have content.                                                                               | Not fixed. Fill them in as heuristic tests are written; until then, use the prototype fixtures for manual checks.                                                                                                                                                                                                                             |
| 3   | The only offline test, `src/test/buildContextCore.test.ts`, reads `src/test/mockCode/MockTest.java`, which isn't tracked in git, so it fails.                                                                                                                                                                                                    | **Fixed on card 18 (proposed):** the test uses an inline source, and the unused `support/mockSource.ts` helper is gone.                                                                                                                                                                                                                       |
| 4   | The README Testing section refers to `src/test/mockCode/` and `priorityHeuristicTests/h1…h5`, neither of which exists. The live tests now live under `src/test/creational/prototype/`.                                                                                                                                                           | **Fixed on card 18 (proposed):** the README describes `npm test` (offline) and `npm run test:live` (the `creational/` tests).                                                                                                                                                                                                                 |
| 5   | There is no way to run only offline tests: `npm test` runs everything, including billed live tests.                                                                                                                                                                                                                                              | **Fixed on card 18 (proposed):** `npm test` is offline and guarded; the billed tests run only through `npm run test:live`. See [Verification (card 18)](#verification-card-18).                                                                                                                                                               |
| 6   | The README says Node 18+, but ESLint 10 needs Node `^20.19.0 \|\| ^22.13.0 \|\| >=24`.                                                                                                                                                                                                                                                           | Not fixed. Update the README prerequisites.                                                                                                                                                                                                                                                                                                   |
| 7   | `@types/vscode` is `^1.138.0` while `engines.vscode` is `^1.120.0`. F5 works, but `vsce package` refuses a types version newer than the engine.                                                                                                                                                                                                  | Not fixed. Align the two before packaging.                                                                                                                                                                                                                                                                                                    |
| 8   | `package.json` depends on `anthropic-ai@0.0.10`, an unofficial package from a different publisher than the official `@anthropic-ai/sdk`. Nothing in `src/` or `scripts/` imports it.                                                                                                                                                             | Not fixed. Propose removing it; it is a needless supply-chain exposure (C8: ask the team first).                                                                                                                                                                                                                                              |
| 9   | `npm install` reports 31 vulnerabilities (27 moderate, 2 high, 2 critical).                                                                                                                                                                                                                                                                      | Not fixed. Review `npm audit` output; Dependabot PRs cover part of this.                                                                                                                                                                                                                                                                      |
| 10  | `package-lock.json` was written by a newer npm. Running `npm install` with npm 10.7 strips its `libc` fields, which shows up as a spurious diff.                                                                                                                                                                                                 | Don't commit that drift (`git checkout -- package-lock.json`). Using a current npm avoids it.                                                                                                                                                                                                                                                 |
| 11  | On Windows with `core.autocrlf=true`, `npm run format:check` flags every file (CRLF vs. Prettier's LF), and `npm run format` would rewrite every file.                                                                                                                                                                                           | Not fixed. Use `git config core.autocrlf input` locally, or add a `.gitattributes` with `* text=auto eol=lf`.                                                                                                                                                                                                                                 |
| 12  | The README clone URL points at `cielbellerose/TechnicalCredit`, while this checkout's `origin` is the fork `XiaoyuZhou000/TechnicalCredit`.                                                                                                                                                                                                      | Not fixed. Confirm which repository the team treats as canonical.                                                                                                                                                                                                                                                                             |
| 13  | `resolveInsertLine` in `src/context/buildContext.ts` uses a non-null assertion (`enclosingClassStartRow!`), which goes against the repository's no-`!` convention.                                                                                                                                                                               | Not fixed. Model the type so the assertion isn't needed.                                                                                                                                                                                                                                                                                      |
| 14  | Live detection is construct-level (it needs a cursor anchor), but the agent is per-file.                                                                                                                                                                                                                                                         | Outlined on card 10. **Built on card 14 (proposed):** the real detector analyses every top-level type (option (a)); see [Real background detector (card 14)](#real-background-detector-card-14).                                                                                                                                              |
| 15  | Before showing a background result, check it still matches the document's current `contentHash` (US-09).                                                                                                                                                                                                                                         | **Resolved on card 17 (proposed):** every read and every click re-checks the document's current hash and the active detector version, so a stale result, fresh or cached, is never shown. See [Background suggestions (card 17)](#background-suggestions-card-17).                                                                            |
| 16  | `PendingAnnotation` can't show unsolicited background results (see [Pending-annotation display](#pending-annotation-display)).                                                                                                                                                                                                                   | **Resolved on card 17 (proposed):** background results appear as passive hints and open the existing preview only when clicked, and previews are scoped per file. See [Background suggestions (card 17)](#background-suggestions-card-17).                                                                                                    |
| 20  | `workspace.onDidCloseTextDocument` fires when VS Code disposes the document, which can lag behind the tab closing, and isn't guaranteed for every tab close (found on card 02).                                                                                                                                                                  | Not fixed. Card 02 reports closes whenever they arrive. If card 05 or 08 needs immediate closes, add `window.tabGroups.onDidChangeTabs` to the monitor. Card 11's runtime rescan reports only documents shown in a tab, so a closed tab whose document is still loaded isn't re-analysed by a version change.                                 |
| 21  | After a window reload, VS Code may restore tabs lazily, so a restored Java file can be reported as `'open'` (when first shown) instead of `'startup'` (found on card 02).                                                                                                                                                                        | Not a bug. Card 09's restart test and demo should accept either trigger.                                                                                                                                                                                                                                                                      |
| 22  | Card 03's temporary run sink starts a mock call on every edit, so the call count while typing is not card 09's demo count (found on card 03).                                                                                                                                                                                                    | Resolved on card 08: the scheduler never starts a second call while one runs, and runs only the latest edit afterwards. While typing there is still one call per settled request until debounce (card 06).                                                                                                                                    |
| 23  | Cached results are never pruned: entries for deleted or renamed files, closed workspaces and retired detector versions stay in `globalState` (found on card 04). Card 04's v1 keys, never read since card 16A, also stay.                                                                                                                        | Bounded by files × detector versions × 4 entries since card 16A (one entry each before). **Partly fixed on card 14 (proposed):** activation deletes v2 scopes of any detector id or version but the two current ones. Deleted files, closed workspaces and v1 keys still stay; prune those by age once a policy is agreed.                    |
| 24  | The cache kept one entry per file and detector version, so when a stale result was stored after the file changed, it replaced the entry for the newer content. That newer content then missed and was analysed again (found on card 08).                                                                                                         | **Fixed on card 16A:** up to 4 results per scope, and a stale store never evicts the current or pending content. Going back to earlier content within 4 distinct contents is a cache hit.                                                                                                                                                     |
| 25  | Interface lists are always empty. The bundled grammar puts `implements`/`extends` lists in a `type_list` node, but `resolveInterfaceNames` and `extractInterfaceMetrics` look for `interface_type_list`, so `implementedInterfaces`, `extendedInterfaces` and nested `implementedInterfaces` are `[]` in every manual prompt (found on card 12). | Not fixed on card 12, which must keep the manual context identical; enum interfaces match classes. Fix proposed as its own card (`tc-ba-task13-fix-interface-lists`); it changes manual prompts, so it needs team agreement, a deliberate update of `src/test/context/__snapshots__/manualContext.test.ts.snap`, and a live heuristic re-run. |
| 26  | The `TCResult` validation rules exist twice: in `detection/validateAnswer.ts` (card 13) and in the cache's private `parseResult` (card 04).                                                                                                                                                                                                      | Not fixed on card 13, which may not change card 04's code. `validateAnswer.test.ts` keeps the two consistent by storing service findings in `ResultCache` and reading them back. Move one validator into a shared module on a card that may change the cache.                                                                                 |
| 27  | Every cache write rewrites a scope's whole value, and `inFlight` only orders writes within one extension host. `globalState` is shared across windows, so a store or recency write from a window that hasn't yet seen another window's store can drop that result (found on card 16A).                                                           | Not fixed. It only costs a repeat analysis. Card 16A skips the recency write when the hit entry is already the most recent, so repeated hits on the same content write nothing.                                                                                                                                                               |
| 28  | ADR edits don't change the real detector's version, so cached results for unchanged Java files keep their earlier ADR links until the file or the detector version changes (found on card 14).                                                                                                                                                   | Not fixed. Folding an ADR-set hash into the identity is out of card 14's scope.                                                                                                                                                                                                                                                               |
| 29  | The background read ADRs from the snapshot's own workspace folder, while the manual command always uses the first folder. They differed only in a multi-root workspace (found on card 14).                                                                                                                                                       | **Fixed on card 14 (proposed):** the background reads the first folder too. Move both to the file's own folder when multi-root support is agreed.                                                                                                                                                                                             |
| 30  | The 30 s cooldown made the time to a current result about 1.7× as long as a 10 s cooldown in the card 15A replay (157.6 s against 92.9 s summed, a 41 % cut, at the median detector time). On a real editing session it added 20–23 s to two of three pauses for no saved requests (found on card 15A).                                          | **Resolved on card 15A (proposed):** `DEFAULT_COOLDOWN_MS` is now 10 000. The reasons are in `measurements/ba-15a-latency.md`, "Decision". Before enabling real analysis, card 15's usage limits must be in place. Re-measure with ADR matching and recorded AI-assisted sessions.                                                            |
| 31  | Each admitted analysis reserves its worst case (48 requests) against the 3,200-request ceiling, so near the end of a 24 h window up to 47 requests can go unused (found on card 15).                                                                                                                                                             | By design: it guarantees an admitted analysis never runs out of budget part-way. The 400-attempt limit has no such waste.                                                                                                                                                                                                                     |
| 32  | A rate-limit pause, a rejected key and an exhausted allowance are kept in memory, so a restart forgets them and the next eligible analysis may send one more request (found on card 15).                                                                                                                                                         | Not fixed. The usage ledger persists, so a restart can't exceed the limit.                                                                                                                                                                                                                                                                    |
| 33  | The usage limits count background analysis only; the manual "Analyse for TC" command is neither limited nor counted, and keeps the SDK's automatic retries (found on card 15).                                                                                                                                                                   | By design. Revisit if manual use should share the limit.                                                                                                                                                                                                                                                                                      |
| 36  | A request recorded and then not sent (the gate closed or the analysis was cancelled while it waited on the lock) stays counted in the usage record (found in the second PR #21 review).                                                                                                                                                          | By design: an overcount is safe, and refunding it would need another transaction that could also fail.                                                                                                                                                                                                                                        |
| 35  | A corrupt `live-quota.json` keeps live analysis closed (`quota-unavailable`) until the file is fixed or deleted; deleting it resets the machine's usage count (found on card 15).                                                                                                                                                                | By design: an unreadable record must not count as zero. Only the user can delete it.                                                                                                                                                                                                                                                          |
| 34  | The card 15A timeline's `slot=` includes time held for the live gate, since admission reuses the slot queue (found on card 15).                                                                                                                                                                                                                  | Not fixed; read `liveWaits` in the scheduler's stats to tell them apart.                                                                                                                                                                                                                                                                      |
| 37  | The TC annotation from `formatTCComment` (`@TechnicalCredit({ benefit: '…', … })`) isn't valid Java. After a preview or Accept the file has syntax errors, so the real detector skips it (`skipped: syntax-errors`) and the file shows no suggestion until it parses again (found on card 17).                                                   | Not fixed on card 17, which keeps the manual command's output. Type identities blank labeling text before parsing, so a handled finding keeps its identity. Fix the format on its own card; it changes what the manual command inserts, so it needs team agreement.                                                                           |
| 38  | Handled findings are kept in memory for the session only, so a restart offers them again. A nested type is keyed by its declaration line's text, so an edit to that line offers them again too (found on card 17).                                                                                                                               | By design on card 17 (its clarification: hidden until that type changes, for the session). Persist them on a later card if needed.                                                                                                                                                                                                            |
