# BA-18 real-call smoke test

**Status**: blocked (2026-11-30). No course-provided Claude credential or permission to use it yet.
This result is reported separately from the offline verdict (`npm test`), which doesn't depend on
it.

## What will run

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

## Record (fill in when it runs)

| Field              | Value                       |
| ------------------ | --------------------------- |
| Date               | —                           |
| Commit             | —                           |
| Approved budget    | —                           |
| Credential state   | present / missing / invalid |
| Requests sent      | —                           |
| Steps and outcome  | —                           |
| Error kind, if any | —                           |
| Status             | blocked                     |

Never record the key, prompts or source text here.
