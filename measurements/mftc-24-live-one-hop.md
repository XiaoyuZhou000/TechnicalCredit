# MFTC-24 one-hop demo and real-mode run

**Status**: the offline verdict passes (`npm test`, 2026-12-04). Two items need a person and are
reported apart from it:

- the mock demo is **pending**: it needs the Extension Host;
- the real-mode run is **not run yet**: it is billed, and needs the payer's approval of the run
  and its budget (16–24 requests).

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

Pending. The steps are in `specs/019-one-hop-e2e-tests/quickstart.md` §4, run over
`src/test/background/fixtures/onehop/` with no scratch files, and the fixtures are restored after.
To be recorded here for each step: the hint state seen, the metadata-only output lines (URIs, hash
prefixes, triggers, outcomes), and the final `git status --short
src/test/background/fixtures/onehop` printing nothing.

## Live run

Not run yet: it awaits approval. Once approved:

```powershell
$env:TC_LIVE_MEASURE = '1'; $env:TC_LIVE_BUDGET = '16'; npm run measure:live-one-hop
```

It writes `measurements/mftc-24-live-one-hop.json`. Its offline proof,
`src/test/measurement/liveOneHop.test.ts`, passes:

- 16 requests, 8 per step, and both steps carry the dependency section, with different
  fingerprint prefixes;
- budgets of 15, 25 and 16.5 are refused before any request;
- a missing key sends 0;
- a 429 stops the run at 1 request, with no retry;
- the record contains no fixture text, member name or finding.

The record will hold, for each step:

- `outcome`, `requests` and `dependencies` (summary count and characters);
- `contextSent`, `namesImportedType` and `fingerprintPrefix`.

It also records the date, commit, budget, credential state, total requests and `stoppedBy`.
