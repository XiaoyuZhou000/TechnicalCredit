# MFTC-24 one-hop demo and real-mode run

**Status**: the offline verdict passes (`npm test`, 2026-12-04). Two items need a person and are
reported apart from it:

- the real-mode run **passed** (2026-12-04 UTC): 16 of an approved 16 requests;
- the mock demo **passed** (2026-12-04), in the Extension Host.

This file holds metadata only: counts, kinds, booleans, hash prefixes and test names. It holds no
source text, summaries, prompts or findings.

## B is context

Imported files are context for A, never targets of their own. The tests below prove that for every
imported file that isn't open in its own right: no job, no cache entry, no suggestion, no
annotation or other edit, and no Claude call with it as the target. Most of them use
`hop.expectContextOnly` in `src/test/background/endToEndHarness.ts`, and all of them pass.

| Test   | Imported files checked              | What it counts                                                                |
| ------ | ----------------------------------- | ----------------------------------------------------------------------------- |
| E2E-50 | `Order`, `OrderRepository`, `Audit` | 1 analysis, 16 calls, all with A as the target; A's hints on A's 2 type lines |
| E2E-51 | `Order`, `OrderRepository`, `Audit` | 8 calls per type of A, one shared context section                             |
| E2E-52 | `Order`, `OrderRepository`, `Audit` | exactly 1 cache key (A's); the scheduler knows only A                         |
| E2E-53 | `Order`, `OrderRepository`, `Audit` | Preview, Dismiss and Accept change A only; B's disk text unchanged            |
| E2E-54 | `Order`, `OrderRepository`, `Audit` | after reopen and restart: 0 new starts, 0 calls                               |
| E2E-61 | `Ledger`, both `Dup` copies         | 2 analyses, both for the targets                                              |
| E2E-62 | `Audit` (imported by B only)        | read 0 times; never summarised                                                |
| E2E-63 | `Shared` (another root)             | 1 analysis, for A                                                             |
| E2E-64 | `Order`, `OrderRepository`          | after A drops the import, a change to `Order` starts 0 and queues 0           |
| E2E-65 | `Dep1` to `Dep9`                    | 1 analysis, for A                                                             |
| E2E-99 | every file but A                    | Accept in A and a change to B leave the scheduler with A only                 |

## Mock demo

**Passed**, 2026-12-04, on `f62eb81`, in mock mode with "Current file and its direct imports",
over `src/test/background/fixtures/onehop/` and no scratch files. The steps are
`specs/019-one-hop-e2e-tests/quickstart.md` §4:

1. Settings: the mock detector and one-hop scope.
2. F5, then the fixture folder and the **Technical Credit** output channel opened.
3. `app/OrderService.java` (A) opened: after the quiet period, a mock hint on each of its types.
4. `lineCount` renamed in `domain/Order.java` (B), unsaved: A's hints disappeared at once.
5. After A's quiet period and cooldown, A's new mock hints appeared.
6. The rename undone: `git status --short src/test/background/fixtures/onehop` printed nothing.

The tester reported every step behaving as written. The output channel's lines weren't captured,
so this record holds no log lines; the offline equivalents are E2E-50 (open A), E2E-70 and E2E-80
(B changes, A's old hints never shown, a new result for A). The demo shows the flow; it proves no
timing or count (constitution XVI).

## Live run

**Passed**, 2026-12-04T08:22:15Z, on `f765bdb`, approved budget 16. Reported apart from
`npm test`, which doesn't depend on it.

```powershell
$env:TC_LIVE_MEASURE = '1'; $env:TC_LIVE_BUDGET = '16'; npm run measure:live-one-hop
```

It went through the production assembly in real mode, with the card 19 index and one-hop scope,
over `src/test/measurement/fixtures/onehop/`. It opened A (`Checkout.java`), waited for A's
analysis, then renamed a public method of B (`Cart.java`) and waited for A's dependency-triggered
analysis. The full record is `measurements/mftc-24-live-one-hop.json`.

| Field               | `first-analysis`    | `after-b-change`     |
| ------------------- | ------------------- | -------------------- |
| `outcome`           | done 1 findings     | done 1 findings      |
| `requests`          | 8                   | 8                    |
| `dependencies`      | 1 summary, 94 chars | 1 summary, 100 chars |
| `contextSent`       | true                | true                 |
| `namesImportedType` | false               | false                |
| `fingerprintPrefix` | `24cb9fcd`          | `3d1835b4`           |

- Credential present; 16 requests in all, within the budget; no rate limit, refusal or timeout
  (`stoppedBy` absent).
- The two steps' fingerprints differ: A's text didn't change, B's did.
- Both prefixes equal those of the offline proof over the same fixtures, as they should: the
  fingerprint depends only on A, the text of B read and the detector version.
- Neither finding names B's type. That is recorded, not required: the card asks for a finding
  informed by B's context, which the section sent in every request provides.

The offline proof, `src/test/measurement/liveOneHop.test.ts`, still covers what one run can't:
budgets of 15, 25 and 16.5 refused before any request, a missing key sending 0, and a 429
stopping the run at 1 request with no retry.
