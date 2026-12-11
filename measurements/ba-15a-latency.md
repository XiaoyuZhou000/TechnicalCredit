# BA-15A · Live background analysis latency and timing

Card BA-15A (Sprint 2). This report measures how long a live background analysis takes, and
uses that evidence, together with edit patterns and call cost, to judge the quiet period
(debounce, 3 s) and the cooldown (30 s before this card, 10 s after it; see "Decision").

Raw evidence, metadata only:

- `ba-15a-live-runs.json`: the live sample;
- `ba-15a-replay.json`: the offline replay;
- `ba-15a-cooldown.json`: the cooldown study (added after review);
- `ba-15a-live-traces.json`: the live trace check (added after review).

They can be regenerated with `npm run measure:live` and `npm run measure:live-traces` (both
billed, approval required), and with `UPDATE_REPLAY=1 npx jest src/test/measurement`. No prompts, source text,
findings or keys are recorded.

## Environment

| Item          | Value                                                                                                          |
| ------------- | -------------------------------------------------------------------------------------------------------------- |
| Date          | 2026-11-28 (UTC 09:40)                                                                                         |
| OS            | Windows_NT 10.0.19045 x64                                                                                      |
| Node          | v20.14.0                                                                                                       |
| Model         | `claude-sonnet-4-6`, max tokens 4096, 30 s per-call timeout                                                    |
| Detector      | `claude@fp-fd1967ca81397adc`, the real background detector (card 14)                                           |
| Path measured | the real `Scheduler` with quiet 0, cooldown 0 and 1 slot, then `RealDetector` and the shared detection service |
| ADRs          | none, so each type makes exactly 8 heuristic requests                                                          |

## Budget

|                 | Declared | Used                                                  |
| --------------- | -------- | ----------------------------------------------------- |
| Analyses        | 4        | 4                                                     |
| Claude requests | 56       | 56                                                    |
| Early stop      | (none)   | none: no rate limit, no unexpected count, no failures |

Approved in chat before the run, and enforced as a hard cap in the harness client.

## Live runs

The fixtures are in `src/test/measurement/fixtures/`. Every run was a distinct content hash
and a cache miss.

| Run | Fixture                         | Chars | Types | Requests | Outcome | Findings | Detector time | Input tokens | Output tokens |
| --- | ------------------------------- | ----: | ----: | -------: | ------- | -------: | ------------: | -----------: | ------------: |
| 1   | `OneA.java` (class)             |   528 |     1 |      8/8 | done    |        4 |        9.07 s |        9 103 |         2 005 |
| 2   | `OneB.java` (interface)         |   400 |     1 |      8/8 | done    |        5 |        8.57 s |        7 215 |         2 043 |
| 3   | `Two.java` (interface + class)  |   741 |     2 |    16/16 | done    |        9 |       16.03 s |       15 710 |         3 736 |
| 4   | `Three.java` (enum + 2 classes) |   766 |     3 |    24/24 | done    |        3 |       22.54 s |       23 373 |         4 355 |

- **Waiting:** in every run the quiet, cooldown and in-flight waits were 0, and the slot wait was
  under 1 ms. The figures above are pure detector service time, from detector start to settle.
- **Cache hits:** none in the sample.

### Summary

| Measure                        | Value                     | Basis                                                   |
| ------------------------------ | ------------------------- | ------------------------------------------------------- |
| Detector time per file: median | 12.55 s                   | 4 runs                                                  |
| Detector time per file: range  | 8.57–22.54 s              | 4 runs                                                  |
| Detector time per type         | 7.5–9.1 s (median 8.3 s)  | 9.07, 8.57, 16.03/2, 22.54/3                            |
| One-type files                 | 8.57 s and 9.07 s         | 2 runs                                                  |
| Requests per type              | 8                         | every run                                               |
| Tokens per type (mean)         | 7 914 input, 1 734 output | 55 401 / 7 and 12 139 / 7                               |
| Tokens per request (mean)      | 989 input, 217 output     | 56 requests                                             |
| Cost                           | unavailable               | no prices were supplied (`TC_PRICE_IN`, `TC_PRICE_OUT`) |

Detector time grows almost linearly with the number of types, because types run one after
another (card 14). Within a type, the 8 heuristic requests run in parallel, so a type costs
about one slow request: roughly 8 s.

## Offline replay

The replay runs the real scheduler on a simulated clock (`src/measurement/replay.ts`).

- **Patterns:** five edit patterns, four synthetic (`burst-pause`, `slow-typing`, `undo-back`,
  `save-heavy`) and one with the edit timings of a real F5 session (`recorded-f5`, 2026-11-28).
- **Grid:** quiet ∈ {1, 2, 3, 5} s × cooldown ∈ {0, 10, 30, 60} s.
- **Detector time:** at the measured low end, median and high end (8.6, 12.6 and 22.5 s).
- **Measures:** detector calls, stale results (finished after the file had moved on), and the
  time from the last edit until a current result exists.

### Quiet period, with no cooldown, summed over the 5 patterns

|   Quiet | Calls (8.6 / 12.6 / 22.5 s) |         Stale | Time to current, summed (s) |
| ------: | --------------------------: | ------------: | --------------------------: |
|     1 s |                20 / 17 / 13 |   12 / 10 / 7 |         57.1 / 83.2 / 139.5 |
|     2 s |                15 / 14 / 11 |     8 / 8 / 5 |         54.4 / 78.7 / 129.5 |
| **3 s** |            **14 / 12 / 11** | **7 / 6 / 5** |     **52.8 / 67.9 / 139.4** |
|     5 s |                14 / 12 / 11 |     7 / 5 / 5 |         62.8 / 74.5 / 149.4 |

- **At the low and median detector times:** 3 s has the fewest calls (tied with 5 s) and the
  shortest time to a current result.
- **Below 3 s:** quiet periods start calls in the middle of typing bursts (`slow-typing` with
  1.5 s gaps, `burst-pause`). Those results are stale by the time they finish.
- **Above 3 s:** 5 s saves nothing more and only delays the result.
- **At the high detector time:** 2 s is marginally faster (129.5 s against 139.4 s, with the
  same number of calls).

### Cooldown, with a 3 s quiet period, summed over the 5 patterns

| Cooldown | Calls (8.6 / 12.6 / 22.5 s) |         Stale | Time to current, summed (s) |
| -------: | --------------------------: | ------------: | --------------------------: |
|      0 s |                14 / 12 / 11 |     7 / 6 / 5 |         52.8 / 67.9 / 139.4 |
|     10 s |                11 / 11 / 10 |     4 / 5 / 5 |         59.0 / 92.9 / 154.1 |
| **30 s** |             **10 / 10 / 8** | **3 / 5 / 3** |   **120.7 / 157.6 / 151.8** |
|     60 s |                   8 / 8 / 8 |     2 / 3 / 3 |       132.2 / 160.1 / 236.5 |

- **At today's 30 s:** 17–29 % fewer calls than no cooldown, but the time to a current
  result is 2.3× (median detector time) longer.
  - **Example,** median detector time: `burst-pause` goes from 15.7 s to 45.7 s, and
    `save-heavy` from 18.1 s to 48.1 s.
- **At 10 s:** most of the call saving at the low detector time (11 calls against 10).
  - **Delay compared with 30 s:** 51 % shorter at the low detector time (120.7 → 59.0 s) and
    41 % shorter at the median (157.6 → 92.9 s).
  - **At the high detector time:** no freshness gain over 30 s, and 2 more calls.
- **At 60 s:** the fewest calls, and the longest delays.

**Per call,** a saved call is worth about 8 requests per type: about 7.9 k input and 1.7 k
output tokens per type.

## Cooldown for integration: time to a current result

Added after review of PR #19. The question is how long, after a developer stops typing, until
the analysis of what they see is available, and what each cooldown costs in Claude requests.

**A pause** is an edit followed by at least 10 s without another, or the last edit of a
pattern. For each pause, the study measures the time until a current result for that content
exists (a finished analysis or a cache hit). **Missed** means the next edit came first, so the
developer never saw a current result for that pause.

### Offline study (real scheduler, 3 s quiet period)

`ba-15a-cooldown.json`, regenerated with
`UPDATE_REPLAY=1 npx jest src/test/measurement/cooldownStudy.test.ts`.

- **Patterns:** 6, the five above plus a 4-minute `work-session` with short, medium and long
  pauses, an undo and saves. 16 pauses in total.
- **Detector time and tokens:** from the live sample. A 1-type file takes 8.8 s (the mean of
  its two runs) and a 3-type file 22.5 s. Each type costs 8 requests, 7 914 input and 1 734
  output tokens.

**1-type file (8.8 s detector):**

| Cooldown | Pauses served | Median wait¹ | Worst wait |  Calls | Requests | Input / output tokens |
| -------: | ------------: | -----------: | ---------: | -----: | -------: | --------------------: |
|      0 s |         15/16 |       11.8 s |     15.6 s |     21 |      168 |          166 k / 36 k |
|      5 s |         15/16 |       11.8 s |     17.4 s |     19 |      152 |          150 k / 33 k |
| **10 s** |     **15/16** |   **11.8 s** | **24.5 s** | **18** |  **144** |      **142 k / 31 k** |
|     15 s |         14/16 |       11.8 s |     30.6 s |     18 |      144 |          142 k / 31 k |
|     20 s |         14/16 |       14.8 s |     35.0 s |     17 |      136 |          135 k / 29 k |
|     30 s |         13/16 |       28.7 s |     38.2 s |     16 |      128 |          127 k / 28 k |
|     60 s |         11/16 |       28.4 s |     68.2 s |     12 |       96 |           95 k / 21 k |

**3-type file (22.5 s detector):**

| Cooldown | Pauses served | Median wait¹ | Worst wait |  Calls | Requests | Input / output tokens |
| -------: | ------------: | -----------: | ---------: | -----: | -------: | --------------------: |
|      0 s |          9/16 |       39.6 s |     43.1 s |     18 |      432 |          427 k / 94 k |
|      5 s |          9/16 |       43.4 s |     46.1 s |     17 |      408 |          404 k / 88 k |
| **10 s** |      **8/16** |   **missed** | **45.7 s** | **16** |  **384** |      **380 k / 83 k** |
|     30 s |          7/16 |       missed |     65.7 s |     13 |      312 |          309 k / 68 k |
|     60 s |          6/16 |       missed |     95.7 s |     12 |      288 |          285 k / 62 k |

¹ The median over all 16 pauses, with missed pauses counted as never answered, so a longer
cooldown can't look faster by missing more pauses. "Missed" means more than half the pauses
were never answered. The worst wait is over the pauses that were answered.

- **1-type file:**
  - **Up to 10 s** the cooldown costs no freshness: 15 of 16 pauses served, with a median of
    11.8 s, the same as no cooldown. Requests fall 14 % (168 → 144).
  - **Beyond 10 s,** pauses start to be missed. At 30 s, 2 more are missed than at 10 s, and
    the median wait rises to 28.7 s, for 11 % fewer requests (144 → 128).
- **3-type file:**
  - **Detector time dominates.** A 22.5 s analysis misses most pauses shorter than about 25 s,
    whatever the cooldown.
  - **Compared with 30 s,** 10 s serves one more pause and cuts the worst wait from 65.7 s to
    45.7 s, for 23 % more requests (312 → 384).

### Live check on real edit timings

`ba-15a-live-traces.json`, run with `npm run measure:live-traces`, approved in chat with a
budget of 56 requests, and 48 used.

- **What ran:** the `recorded-f5` pattern (the edit timings of a real F5 session: 3 pauses over
  55 s) in real time.
- **The path:** the real scheduler, a 3 s quiet period, the real detector and Claude on
  `OneA.java` (1 type).
- **Cooldowns:** 10 s, then 30 s.

| Cooldown | Calls | Requests | Input / output tokens | Detector time per call | Wait after each pause (live) | Same pauses, offline model |
| -------: | ----: | -------: | --------------------: | ---------------------: | ---------------------------: | -------------------------: |
| **10 s** |     3 |       24 |        27 309 / 6 025 |        8.5, 8.1, 8.5 s |       **11.6, 11.1, 11.5 s** |         11.8, 11.8, 11.8 s |
|     30 s |     3 |       24 |        27 309 / 6 239 |        9.4, 8.4, 8.9 s |       12.4, **31.8, 34.4 s** |         11.8, 31.6, 34.1 s |

- **Agreement:** the live waits are within 0.8 s of the offline model at every pause, with the
  same calls and requests. The offline study's numbers are therefore a fair guide for the real
  path.
- **On a real editing session,** a 30 s cooldown added 20–23 s to two of the three pauses and
  saved no requests at all.

## Recommendation

**For integration: a 3 s quiet period and a 10 s cooldown.**

- **Quiet period, 3 s:**
  - **What the replay shows:** it is the best or tied for best at the low and median detector
    times. Shorter quiet periods start calls in the middle of a typing burst, and those results
    are stale before they finish.
  - **Why not latency:** the quiet period is set by edit gaps, not by network latency.
- **Cooldown, 10 s:** it is the longest cooldown that costs no freshness on 1-type files.
  - **Against no cooldown:** 15 of 16 pauses served and a 11.8 s median, the same as 0 s, with
    14 % fewer requests.
  - **Against 30 s:** the median wait falls from 28.7 s to 11.8 s, and 2 more pauses are
    served, for 12.5 % more requests (1-type) or 23 % more (3-type).
  - **Live confirmation:** 11.1–11.6 s waits against 31.8–34.4 s at 30 s, for the same 24
    requests.
  - **Why not 0 s:** a 0 s cooldown removes the per-file limit on call rate. A continuously
    edited file would be re-analysed back to back.

**Conditions before enabling real background analysis with these values:**

1. **Card 15's controls are in place:** explicit live enablement, a valid credential, and a
   global request budget with a per-analysis cap.
   - **Per file:** with a 3 s / 10 s setting, a continuously edited file can start a new
     analysis about every 22 s (1 type: 3 s quiet + 8.8 s detector + 10 s cooldown), about 22
     requests a minute. A 3-type file manages about every 36 s, about 40 requests a minute.
   - **Overall:** with the global limit of 2 concurrent calls, that is at most about 80
     requests a minute. The budget must bound this.
2. **Keep the limits that bound this today:** one call per file (in-flight deduplication), and
   the global limit of 2 concurrent calls.
3. **ADRs:** where a workspace has ADRs, each candidate adds an ADR-matching request.
   Re-measure request counts there before relying on these figures.
4. **First live sessions:** watch the `timing` lines. If detector time per type differs much
   from 8–9 s, re-run the study with `npm run measure:live`, then
   `UPDATE_REPLAY=1 npx jest src/test/measurement`.

## Decision (2026-11-29)

**Applied: `DEFAULT_COOLDOWN_MS` is lowered from 30 000 to 10 000 ms. `DEFAULT_QUIET_MS` stays
at 3000 ms.** The card owner decided this after the review of PR #19, for three reasons:

1. **Fresh results are the point of a background agent.** It analyses without being asked, so a
   result that arrives long after the developer stopped typing is worth less.
   - **Evidence:** on the recorded F5 session, a 10 s cooldown gave the current result
     11.1–11.6 s after each pause. At 30 s, two of the three pauses waited 31.8–34.4 s.
2. **Each request is cheap.** On `claude-sonnet-4-6` a request costs about $0.0067: an average
   of 1 058 input and 235 output tokens over 104 live requests, at the $3 / $15 per million
   token list price. That is about $0.05 per top-level type per analysis.
   - **The trade-off:** the extra calls a 10 s cooldown makes compared with 30 s (12.5–23 % more
     requests in the study) are a small amount in absolute terms.
3. **AI-assisted coding changes how files are edited.** With an AI assistant writing code, a file
   tends to change in long bursts while code is generated, followed by long waits while the
   developer reads it or the assistant works elsewhere.
   - **Why that favours 10 s:** what matters is how soon after a burst ends the analysis of its
     final state arrives, and a shorter cooldown shortens exactly that wait. The long waits
     between bursts mean the shorter cooldown adds few calls overall.
   - **Not yet measured:** this reason rests on the team's experience of the workflow. Recording
     the edit timings of a few AI-assisted sessions, and replaying them with the study, would
     confirm it.

**What it changes:**

- **Code:** only the default in `src/background/scheduler/scheduler.ts`, verified by
  `src/test/background/timingDefaults.test.ts` on the fake clock.
- **Mock mode:** analyses sooner after a recent analysis. It makes no Claude calls, so nothing
  becomes billable.
- **Real mode:** still makes no Claude call until card 15. The conditions above still apply
  before real background analysis is enabled.

The decision is recorded as **Proposed (card 15A)** in `ARCHITECTURE.md` (scheduler rule 10)
until the PR is approved.

## Uncertainty and data still needed

- **Small live sample:**
  - one or two runs per type count;
  - one live trace pattern, run once per cooldown;
  - one model, one machine, one day, so API latency may vary.
- **Mostly synthetic patterns:** only `recorded-f5` comes from real editing. The served counts
  depend on the pattern mix.
- **No ADR matching** was measured. It adds requests in a second phase and lengthens each type.
- **Not measured here:** result delivery (card 17, `delivery=n/a`), and several files edited at
  once (the global limit of 2).
