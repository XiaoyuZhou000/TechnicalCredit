# BA-18 real-call smoke test

**Status**: passed (2026-12-01 UTC). This result is reported separately from the offline verdict
(`npm test`), which doesn't depend on it.

## What runs

Card 15's bounded run, reused rather than a second live client (constitution V):

```powershell
$env:TC_LIVE_MEASURE = '1'; $env:TC_LIVE_BUDGET = '8'; npm run measure:live-controls
```

It goes through the real background detector with an attempt limit of 1, then:

1. checks that a 4-type file is skipped with no request (the per-analysis type cap);
2. sends one 1-type analysis on `src/test/measurement/fixtures/OneA.java` (8 requests);
3. checks that a further analysis is refused by the used-up attempt.

It stops on HTTP 429 without retrying. It writes `measurements/ba-15-live-controls.json`,
metadata only.

## Credential-free path

Without a key it sends nothing and says so: "no API key configured; 0 requests sent (missing-key
path)". That path is proven offline by `src/test/measurement/liveControls.test.ts`.

## Record

| Field              | Value                                                                     |
| ------------------ | ------------------------------------------------------------------------- |
| Date               | 2026-12-01T02:14:14Z                                                      |
| Commit             | `16c4eeb`                                                                 |
| Approved budget    | 8                                                                         |
| Credential state   | present                                                                   |
| Requests sent      | 8                                                                         |
| Steps and outcome  | four-types: `skipped:too-many-types`, 0 requests, 0 attempts, gate `open` |
|                    | one-type: `done 4 findings`, 8 requests, 1 attempt, gate `limit`          |
|                    | over-limit: `skipped:live-disabled`, 0 requests, 1 attempt, gate `limit`  |
| Error kind, if any | none                                                                      |
| Status             | passed                                                                    |

The full record is `measurements/ba-15-live-controls.json`.

Never record the key, prompts or source text here.
