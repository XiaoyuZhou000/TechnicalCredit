<!--
Sync Impact Report
- Version change: 1.6.0 → 1.7.0 (MINOR: new principle X and materially expanded guidance;
  nothing removed or redefined)
- Reason: preparing BA-18 · End-to-end Interactive Integration and Regression Tests, the card that
  proves the whole interactive workflow offline and runs the bounded real-call smoke test.
  BA-17 (PR #22) is still in review, so BA-18 depends on an unmerged card.
- Added principle: X. Verified End to End, Offline First
  - the end-to-end suite wires the real modules and fakes only external boundaries
  - one offline npm script is the default verification command; anything billable is opt-in
  - acceptance criteria map to named offline tests, including the 0 → 1 → 2 → 2 sequence
  - tests are never weakened to pass; defects get a scoped fix or a known issue
  - F5 may demonstrate what offline tests prove, as demo evidence, never as the proof
  - external (live API) results are reported separately from offline correctness
  - test commands, evidence and known limitations are documented for the final demo
- Modified principles (titles unchanged):
  - IV. Deterministic Offline Tests: F5 runs may now demonstrate offline-proven behaviour
    (such as a `cache hit` line), but still never prove a timing boundary or a call count.
    Needed for BA-18's acceptance criterion on cached-result reuse in the Extension Host.
- Modified sections:
  - Development Workflow and Quality Gates: a card whose dependency is still in review may
    branch from it and keeps a draft PR until it merges; CI on PRs is corrected (it runs
    tsc-check, lint-check and format-check, observed on PR #22, but not Jest); the offline
    gate may use principle X's command once it exists
  - Governance: the Constitution Check now covers principles I–X
- Removed sections: none
- Templates: plan-template.md reads its Constitution Check gates from this file at runtime;
  spec-template.md and tasks-template.md need no change.
- Deferred items:
  - TODO(SHARED_LOCATION): sprint-2-integration still gitignores .specify/ and specs/, so this
    file is local only. Decide whether the team shares it.
  - TODO(PROPOSED_MARKERS): ARCHITECTURE.md still marks merged cards 09, 11, 12, 13, 14, 15 and
    15A as "Proposed".
  - TODO(OFFLINE_COMMAND): the offline script's name, and whether `npm test` changes meaning,
    are for BA-18's spec and the team (CLAUDE.md must follow if `npm test` changes).
  - TODO(LIVE_CREDENTIAL): the real-call smoke test waits for the professor-provided credential
    and permission to use it.
-->

# TechnicalCredit Background Agent Constitution

## Core Principles

### I. VS Code-Free Core

Context building, detection, scheduling, caching, hashing, and prompt construction and parsing
MUST be importable without `vscode`. Only thin adapters (for example `fileEventMonitor.ts`) and
the composition root (`backgroundAgent.ts`) MAY import `vscode`. Dependencies point one way:
adapters → core. A module counts as core only if Jest's node environment can load it.

Rationale: the core is only worth testing if it can run offline. The extension host isn't
available to Jest.

### II. Scheduler Owns Per-File State

The `Scheduler` is the single owner of per-file state, keyed by `workspaceId + fileUri`, never
by content hash. For each file it holds at most one active request and at most one pending
snapshot: the latest not-yet-started content.

- The file-event monitor reports and the scheduler decides. Event handlers MUST NOT hash,
  coalesce, debounce, cool down, cache or launch detectors.
- New behaviour (coalescing, debounce, cooldown, version re-analysis) MUST extend the existing
  scheduler state. A second queue, run sink, wrapper or per-file map is prohibited.
- New content arriving while a request is active only replaces pending. It MUST NOT start or
  cancel another request for that file.
- Close drops pending work and timers for that file. Disposal aborts active work and clears all
  state. A late completion or stale timer callback MUST NOT overwrite newer state.
- Timers are part of per-file state:
  - A file has at most one wake-up timer, and only while it has pending work. An idle file
    MUST NOT keep a running timer, even if it changed or settled recently.
  - A new deadline reschedules the existing timer; it never adds a second one.
  - The timer is cleared on dispatch, cache hit, close and disposal.
- When a timer fires, the scheduler MUST re-validate before launching anything:
  - the file is still open
  - the pending snapshot is still the latest
  - no request is active for the file
  - the cache still misses

  If any check fails, it does nothing or reschedules.
- Deadlines are computed from recorded event times, never from when a callback happened to run:
  - the latest meaningful change's `observedAt` (`lastChangeAt`)
  - the last detector completion (`lastSettledAt`)
- A file's deadlines combine in a single eligibility calculation (`eligibleAt`). A new timing
  rule, such as cooldown, MUST extend that calculation. It MUST NOT add a second timer, wake-up
  path or "is it due" check.
- **Work the live gate stopped** (card 15) is kept, not dropped: a skip that sent nothing waits
  for the gate again, and a run the gate interrupted is retried once when it reopens. If that
  retry is interrupted too, the content waits for a new edit or an explicit Enable or Retry. It
  MUST never loop, and an ordinary failure is never retried.
- A **detector completion** is a request that settled: success, failure, cancellation or
  timeout. It is recorded with the scheduler clock when the request is released. A cache hit,
  a repeat or a dropped pending snapshot is never a completion, so none of them starts or
  restarts a cooldown.

Rationale: the earliest start, max(last change + debounce, last completion + cooldown), needs
all per-file timing in one place. Duplicated bookkeeping drifts. A timer that trusts the state
it was scheduled under will launch stale or duplicate work.

### III. Cache First, Never Show Stale Results

- A cache entry's identity is workspace + file URI + content hash + detector ID and version.
- The cache MUST be rechecked immediately before every detector launch, including delayed
  launches. A hit starts no call.
- A successful result, including empty findings, is stored under the content actually
  analysed. Failed, cancelled or timed-out results MUST NEVER be cached or retried
  automatically without a new eligible trigger.
- Caching and display are separate. Before any result is shown, its content hash and detector
  version MUST match the current document and detector. A stale result can be cached but MUST
  NOT be displayed.
- A report is a **repeat** when the file is open and its content hash and detector version
  equal the file's latest report. Document version numbers are never compared.
- A repeat (unchanged save, Auto Save, open, activate, startup or edit) is observation only. It
  MUST NOT look up the cache, create or replace an analysis job, or move a debounce or cooldown
  deadline.
- Only a first report or a **meaningful change** (anything that is not a repeat) may move
  `lastChangeAt`. A reopen after close is a first report.
- Retention is bounded per scope (workspace + file URI + detector ID and version): at most a
  fixed number of content hashes, currently 4, with least-recently-used eviction by a persisted
  use counter, never by wall-clock time. Changing the capacity or eviction rule is a contract
  change to `ARCHITECTURE.md`.
- A stale result MUST NOT evict the file's current or pending content. The scheduler passes
  those hashes as protected on every store; if every entry is protected, the new result is not
  retained rather than displacing one.
- Every stored value is validated on read. An unreadable, corrupt or foreign-format value is a
  miss, and `lookup` and `store` never throw.
- Any change that can alter findings (model, prompts, validation, type selection) MUST change
  the detector version, so old results stop matching. A snapshot test of the version makes
  every such cache invalidation a visible, reviewed change.

Rationale: once the detector is live, every avoidable call costs money and latency. A stale
finding shown as current misleads the engineer. A stale write that evicts the current content
forces a second paid analysis of work already done (known issue 24, fixed on card 16A).

### IV. Deterministic Offline Tests (NON-NEGOTIABLE)

- Time is injected through a `Clock` interface (`now`, `setTimeout`, `clearTimeout`). Core
  modules MUST NOT call `Date.now`, global `setTimeout` or `clearTimeout`, or patch globals.
- For the scheduler and the detectors, only the composition root (`backgroundAgent.ts`) binds
  the real clock. Adapters MAY stamp event times (`observedAt`) with real time, on the same
  time base as that clock.
- `Clock` keeps the mock detector's `MockTimers` signatures, so a single fake clock drives
  both the scheduler and the mock detector.
- Every scheduling, timer or cache rule MUST be proven by offline Jest tests. Those tests use
  a fake clock, controllable detector promises, and an in-memory `CacheStore`.
- Tests assert exact detector-call counts, the pending snapshot, and cache hits and misses.
- Tests assert timer creation and cleanup: no timer remains after dispatch, cache hit, close,
  disposal or for an idle file.
- Every boundary is tested on both sides: just before and at a deadline, and both orders when
  two deadlines combine.
- Manual F5 runs smoke-check activation and visibility, and MAY demonstrate behaviour that
  offline tests already prove (principle X). They MUST NOT be the proof of a timing boundary or
  a call count.
- Offline suites MUST NOT import `@/utils/claude` or need an API key. Live-path behaviour
  (credential states, rate limits, timeouts, budgets, retries) is tested through an injected
  fake Claude client and the fake clock.

Rationale: async timing bugs are intermittent. Only a controlled clock reproduces them every
time.

### V. Bounded, Explicit Claude Usage

- The mock detector is the default (`technicalcredit.background.detector` is `mock`). Real mode
  is opt-in.
- Only the composition root `backgroundAgent.ts` MAY import `@/utils/claude`, to bind
  `callClaude` into the real detector. No other module under `src/background/` MAY import it
  or `@anthropic-ai/sdk`. Check: `grep -rln "utils/claude\|anthropic-ai" src/background` lists
  only `backgroundAgent.ts`.
- Every real-mode call MUST ask the live-call gate (card 15's `LiveController`) first. A closed
  gate gives `skipped: live-disabled` and makes no call. Only that controller may open it.
- Live background analysis MUST be explicitly enabled, MUST have a valid credential, and MUST
  respect global concurrency and per-analysis caps. Activating the extension MUST NOT start
  paid calls.
- **Enablement** is an explicit user action, and it is off by default.
  - Selecting real mode, activating, upgrading or changing a setting from another source MUST
    NOT open the gate on its own.
  - What enables paid calls MUST NOT be read from settings a repository can ship (workspace or
    folder `.vscode/settings.json`). A per-workspace choice lives in extension-owned state.
  - An untrusted workspace (VS Code Workspace Trust) never makes a live call.
- **Credentials** come only through the team's agreed local mechanism.
  - A missing or invalid credential is a stable, reported state. It closes the gate until the
    credential changes, and it MUST NOT be retried in a loop.
- **Usage is counted in paid attempts, and every request counts** (card 15).
  - The limit is paid analysis attempts per rolling 24 h per machine (400), with a separate
    ceiling on requests (3,200). An attempt counts once it sends its first request, including
    one later cancelled or failed; cache hits and skips that send nothing are free.
  - A client's automatic retries are either disabled or counted against the same limits. The
    SDK retries by default, so this is a choice to make explicitly, not to inherit.
  - A request is recorded before it is sent, and the gate and the abort signal are checked again
    after recording, right before sending. A recorded request that isn't sent stays counted:
    an overcount is acceptable, an undercount is not.
- **One shared usage record, admitted atomically.**
  - Usage lives in one record shared by every window on the machine. Admission checks every
    limit and reserves the analysis's worst case in one atomic step, so no two windows can take
    the same last slot and no admitted analysis runs out of budget part-way.
  - A reservation holds a lease that each recorded request renews. A request from a released or
    expired reservation is never recorded or sent.
  - The record MUST fail closed: an unreadable, corrupt or locked record, or a failed write, is
    never taken as zero usage. No paid call is made until a re-check succeeds.
  - Locks name a verifiable owner. A lock is broken only when its owner is provably gone, never
    for a live owner however old; ownership is checked before writing and before releasing.
  - Entries dated in the future (the clock was set back) are rebased to now, so a clock change
    can't keep the limit blocked.
- **Limits work through the scheduler** (principle II).
  - Concurrency and usage caps extend the existing slot queue and pending snapshot. They never
    add a second queue, drop the latest pending content, or bypass the cache recheck.
  - Deferred work stays eligible under the usual rules.
  - The global limit (card 11, `maxConcurrent`) is the concurrency cap. Card 15 tunes or
    extends it rather than adding another.
- **Failure behaviour** is bounded and visible.
  - A rate limit (HTTP 429), a timeout or an exhausted allowance MUST NOT cause an immediate
    automatic retry.
  - Any backoff is bounded, runs on the injected `Clock`, and is shown in status.
  - An exhausted allowance closes the gate until it resets or the user acts.
  - A provider-side spending limit is a backstop only, never the extension's limit.
- A real analysis is all or nothing and time-bounded: the first type that fails, times out or
  is cancelled ends the file, and a partial result is never cached. An analysis stopped by a
  per-analysis cap is likewise never cached as complete.
- **Live runs** (measurement or smoke) are opt-in, approved by the person paying before each run,
  hard-capped by a request budget enforced in the client wrapper, stopped on HTTP 429 without a
  retry, and kept out of the offline suites. Evidence that changes a default is recorded under
  `measurements/` with its reasons.
- `src/prompts/heuristics/` is tuned by OPRO. Prompt changes are proposed and agreed first,
  never hand-edited.
- The manual "Analyse for TC" command keeps its existing behaviour. It bypasses the background
  cache and scheduler.
- A limit applies only to what it is meant to limit. Rate limits such as the cooldown, and any
  future usage cap, govern detector calls. They MUST NOT delay or block a cache answer, which
  costs nothing.

Rationale: per-file deduplication alone does not limit API use across a workspace. Paid usage
has to be an explicit, bounded decision. A limit that also slows free work costs latency and
saves nothing (PR #11 review). A repository that could switch paid calls on through its own
settings would bill whoever opens it. A limit that counts analyses but not retried requests
under-counts exactly when the API is struggling. A limit kept per window, or read and written
without a shared lock, is no limit across windows (PR #21 review).

### VI. No Source Text or Secrets in Output

Logs, the output channel, status pages and test snapshots MUST show only metadata: file name or
URI, version, hash prefix, trigger, state, counts and timing. They MUST NOT contain source text,
prompts, full findings or credentials. `.env` is never committed, and `ANTHROPIC_API_KEY` is
never printed. Credential state may be reported only as present, missing or invalid, never as
the value or any part of it. Cached results stay on the machine that produced them and are
never synced.

The labeling UI (principle IX) MAY show a finding's text in the editor, where the engineer asked
for it. That is the product, not a diagnostic; it never reaches logs, status pages or test
snapshots.

Rationale: users' source code and keys must not leak through diagnostics.

### VII. Simplicity and a Tight Dependency List

No npm dependency is added without the team's approval. Prefer Node built-ins (`crypto` for
SHA-256) and hand-written fakes. Extend existing modules, contracts and naming patterns before
introducing new ones. Defaults that can be tuned (3 s debounce, 10 s cooldown since card 15A)
live in code until a requirement asks for user configuration. A changed default MUST cite
recorded evidence, such as a `measurements/` report, in `ARCHITECTURE.md`.

Every tunable duration MUST be rejected at construction unless it is finite, ≥ 0 and ≤ 2³¹−1
ms. Node runs any longer timer delay after 1 ms, so an out-of-range setting would make a timer
spin.

Rationale: a small surface keeps the extension auditable and lets later cards build on the
same scheduler. A setting that can only be misused should fail loudly once, not loop forever.

### VIII. Read-Only, Truthful Inspection

Status pages, inspection APIs (`fileState()`, `stats()`, `pendingCount()`) and the events that
feed them observe the Background Agent. They never steer it.

- **Read-only**:
  - an inspection surface MUST NOT trigger analysis, change scheduler or cache state, insert
    text or edit documents
  - it MUST NOT offer a message channel that could do any of these
  - it stays separate from the Accept/Dismiss annotation UI
- **Truthful at read time**: every view MUST apply the current rules when it is read. Expired,
  superseded or stale state MUST NOT be reported as live, whether that is an expired kept
  record, a stale result, or a deadline that has already passed.
- **VS Code-free model**: the status snapshot and its change events are plain, frozen, metadata-
  only values built in core code (principle I). Rendering is a pure function from snapshot to
  HTML, testable offline. Every value it embeds is escaped.
- **Isolated observers**: a throwing or slow subscriber MUST NOT break or delay scheduling, in
  the same way as `onSettled`. Subscriptions return a disposer.
- **Webview safety**:
  - only VS Code's built-in Webview API
  - one tab per command: running it again reveals the existing tab
  - a strict Content Security Policy (`default-src 'none'`, nonce-only scripts if any, no
    remote resources)
  - every subscription and timer is disposed when the panel or the extension closes, without
    affecting background analysis
- **Honest labelling**: while the mock detector is in use, the page says "Sprint 1 mock
  detector" and never presents mock findings as real Technical Credit advice. It shows counts
  and metadata only (principle VI).
- **Honest live state**: when real mode is selected, the page shows whether the live-call gate
  is open and why not, the credential state (principle VI) and usage against its limits. A
  skipped or deferred call is never shown as an analysis.

Rationale: a status page that can act, or that shows a stale picture, would undermine the
guarantees principles II–VII establish. Inspection has to be as trustworthy as the scheduler it
reports on.

### IX. Passive, Current Suggestions

Background results reach the engineer only as passive suggestions in the existing labeling UI
(BA-17). The engineer decides what, if anything, changes in their source.

- **Nothing edits without a click**: background work MUST NOT insert, change or remove document
  text. Only an explicit engineer action (Preview, Accept, Dismiss) may edit, and it reuses the
  existing labeling commands.
- **One delivery boundary**: a fresh successful result and a valid cache hit reach the same
  presentation adapter, carrying the full identity: workspace, file URI, analysed content hash,
  detector ID and version, and anchored findings. An empty result shows nothing.
- **Current twice (US-09)**: before a suggestion is shown or refreshed, and again immediately
  before a click opens its preview, the current document's content hash and the active detector
  version MUST match the result's identity. A closed file or a newer snapshot also suppresses
  it. A stale result, cached or fresh, is never presented.
- **Isolated per file**: previewing, accepting or dismissing in one file MUST NOT dismiss or
  change pending previews in another. Anchors stay correct across several findings.
- **No feedback loop**: an edit made by the labeling flow MUST NOT start an uncontrolled
  analysis loop or bring back a finding the engineer already accepted or dismissed. How such
  edits are treated, and when a suggestion clears because its source changed, is defined in the
  card's spec and proven by offline tests.
- **Layering**: the delivery boundary and suggestion state are vscode-free core code (principle
  I). CodeLens registration, document reads and edits live in the UI layer.
- **Honest labelling**: a mock finding is never presented as real Technical Credit advice.
- **The manual command is unchanged**: "Analyse for TC" keeps its explicit behaviour and its
  bypass of the background cache and scheduler.

Rationale: an analysis can take seconds, so a result can arrive after the engineer has moved on.
Showing it against changed content would anchor advice to the wrong code; editing on its own
would take control of the engineer's file. A suggestion is only useful if it is current and
optional.

### X. Verified End to End, Offline First

The whole interactive workflow, from a Java file event through the scheduler, the shared detector
or a valid cache hit, a current suggestion, to the engineer's Preview, Accept or Dismiss, is
proven offline (BA-18). The manual workflow is proven unchanged alongside it.

- **Real modules, faked boundaries**: the end-to-end suite wires the production modules the way
  the composition root does: the file-event core, scheduler, result cache, background and real
  detectors with the shared detection service, construct enumeration with the real parser, the
  suggestion store, presenter and pending-preview model. Only external boundaries are fakes: the
  Claude client, the clock, the `CacheStore`, the ADR reader and the editor. A fake for an
  internal module is allowed only where that module's own unit tests already prove it, and the
  suite names which.
- **One offline command, the default**: a single npm script runs every offline suite. It needs
  no credential and no network, and it is the verification command that docs and PR Testing
  sections cite. Every offline test file fails if `@/utils/claude` is loaded. Anything that can
  incur charges runs only through a separate, explicitly named opt-in. `npm test` keeps its
  current meaning unless the team agrees to change it, and CLAUDE.md is updated in the same
  change if it does. A new script is not a new dependency (principle VII).
- **Acceptance by named tests**: each acceptance criterion maps to a named offline test. That
  includes the Sprint 1 timing sequence 0 → 1 → 2 → 2, asserted with the fake clock.
- **Tests are never weakened to pass**: a test that exposes a defect in another card's code gets
  either a scoped fix in its own commit, with that card's owner told, or a known issue with a
  follow-up card. It never gets a loosened assertion, a skip, or a longer timeout.
- **F5 demonstrates; offline proves**: an Extension Host run may show what offline tests prove:
  activation, the status page, suggestions on the right Java lines, Preview, Accept and Dismiss,
  and a `cache hit` line where a second detector call would otherwise be. It is recorded as
  demo evidence (steps and the metadata-only lines observed) and never replaces the offline
  proof.
- **External results reported apart**: the real-call smoke test follows principle V's live-run
  rules. It records call counts, the outcome or error kind, and the credential-free path, as
  metadata only under `measurements/`. An unavailable or failing external API is reported
  separately: it never fails or blocks offline acceptance, and it never excuses an offline
  failure.
- **Evidence for the demo**: the test commands, their results, the F5 and smoke-test evidence,
  known limitations, and work deliberately left for later are documented where the team agrees
  (by default `ARCHITECTURE.md`'s build and verification sections, plus the card's
  `measurements/` report).

Rationale: each card proved its own module; only an end-to-end suite proves they work together.
Faking an internal module there would test the fake. A default command that can bill someone
will eventually bill someone. A live check that depends on an outside service can't be allowed to
decide whether the code is correct, in either direction.

## Technology and Scope Constraints

- TypeScript with `strict` enabled: no `any`, no non-null assertions (`!`). Imports go through
  the `@/` alias. Bundled by esbuild; VS Code `^1.120.0`.
- Analysis targets Java documents only. Unsupported schemes and languages are ignored at the
  monitor boundary.
- Background Agent code lives under `src/background/`, split by responsibility (`events/`,
  `scheduler/`, `cache/`, `detector/`). Its tests live under `src/test/background/`.
- Contracts already agreed in `ARCHITECTURE.md` (detector, file events, result cache,
  scheduler) are extended, not replaced. Contract changes update `ARCHITECTURE.md` in the same
  change.
- When a change widens or narrows what an existing counter, log line or rule means, it MUST:
  - document the new meaning on the type and in `ARCHITECTURE.md`
  - re-read every rule it touches for statements the change makes false, such as "starts
    inside `submit`" or "only X reads `Date.now`"
- New commands:
  - are declared in `package.json` `contributes.commands`, titled `Technical Credit: …`
  - are registered as disposables through the existing composition root or `registry.ts`
  - are never wired in core code
- New settings:
  - are declared in `package.json` `contributes.configuration` under `technicalcredit.*`
  - state their scope and why it fits. A setting that enables paid calls or chooses a
    credential is never honoured at workspace or folder scope (principle V)
- Each Trello card is one feature. A spec covers one card, and the spec's dependencies match
  the card's "Blocked by" list. A card split into lettered sub-cards (15A, 16A) gets one spec
  per sub-card, and the parent card lists what each sub-card delivered and what remains.
- A contract section marked "Proposed" in `ARCHITECTURE.md` keeps that marker until its PR is
  merged. The next change to that section, or a dedicated follow-up, clears it, and the
  matching Trello decision or blocker card is moved in the same step.

## Development Workflow and Quality Gates

- Background Agent cards follow the team's established variant of CLAUDE.md's naming, where
  `<NN>` may carry a sub-card letter (`15A`, `16A`):
  - Branch: `tc-bg-task<NN>-<kebab-desc>`, cut from the latest integration branch of the
    current sprint (Sprint 2: `sprint-2-integration`).
  - Commits: `TC-BG-TASK<NN> lowercase description`.
  - PR title: `TC-BG-TASK<NN> Title Case Description`.
  - PRs target the same integration branch.
  - If a card it depends on is still in review, its branch MAY be cut from that card's branch. It
    is rebased onto the integration branch once the dependency merges, and its PR stays a draft
    until then.
- Commit one coherent change at a time as work progresses. Never push, force-push, open a PR,
  or commit to `main` unless asked.
- Before review, these MUST pass:
  - `npm run tsc:check`
  - `npm run lint:check` (zero warnings, no `eslint-disable`)
  - the format check: `npm run format:check`, or on a Windows CRLF checkout
    `npx prettier --check . --end-of-line auto`
  - the offline suite for the changed area, run by path (for example
    `npx jest src/test/background`), or once it exists, principle X's offline command
- CI on PRs runs `tsc-check`, `lint-check` and `format-check` (observed on PR #22). It doesn't
  run Jest, so the offline suite is still a local gate. Report the local results in the PR's
  Testing section.
- `npm test` includes live, billed heuristic tests. It runs only when explicitly requested.
- PRs fill every section of the pull request template and need at least one teammate's
  approval. Self-merging is not allowed.
- A PR that amends an agreed `ARCHITECTURE.md` contract or another card's tests says so in its
  Summary. It stays a draft until that card's owner approves.
- Review comments are answered in their own thread, naming the commit that addresses them, or
  saying why not and what the alternative is. Resolving a thread is the reviewer's call.
- Each card's acceptance criteria map to named offline tests before the card moves to Under
  Review.

## Governance

This constitution governs every Spec Kit artefact (spec, plan, tasks) for the Background Agent.
It supersedes conflicting guidance in those artefacts. CLAUDE.md remains the runtime guide for
day-to-day conventions. Where the two disagree, raise it and amend one of them rather than
silently picking a winner.

- **Amendments**: proposed in a reviewed change that states the rationale, approved by at least
  one teammate, and accompanied by an updated Sync Impact Report.
- **Versioning**: semantic. MAJOR removes or redefines a principle. MINOR adds a principle or
  section or materially expands guidance. PATCH clarifies wording.
- **Compliance**: every `/speckit-plan` Constitution Check verifies principles I–X. Any
  violation is recorded with its justification in the plan's Complexity Tracking table.
  Reviewers reject changes with unjustified violations.

**Version**: 1.7.0 | **Ratified**: 2026-11-23 | **Last Amended**: 2026-11-30
