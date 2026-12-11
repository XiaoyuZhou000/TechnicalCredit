# TechnicalCredit

TechnicalCredit is a VS Code extension for finding **Technical Credit** in Java:
design choices that make a system easier to evolve. It analyses a selected
construct on demand or watches open Java files in the background. Findings
appear as inline suggestions that you can preview, accept, or dismiss. An
accepted suggestion inserts a `@TechnicalCredit` comment with its category,
evidence, and analysis mode.

This is the CS6510 Advanced Software Development project by Dharana, Kinsey,
Benedikt, and Rowan. It asks whether prompt engineering, structural context,
and the Anthropic API can reliably detect and annotate Technical Credit. The
eight categories are abstraction, modularity, API stability, automation,
compliance readiness, observability, configurability, and reusability.

Project links: [report and documentation](https://www.overleaf.com/read/gwfmbbtnpgnt#db500d)
and [presentation/demo](https://docs.google.com/presentation/d/1WZ43UPL2MukiH-vXycmLBrYOlTSiQpsbuTnpMLBEbaI/edit?slide=id.g3e88f8db96b_0_5#slide=id.g3e88f8db96b_0_5).

## Requirements

- VS Code 1.120 or newer.
- Node.js 20.19+, 22.13+, or 24+ and npm (required by ESLint 10).
- The [esbuild Problem Matchers extension](https://marketplace.visualstudio.com/items?itemName=connor4312.esbuild-problem-matchers)
  for the F5 development launch task.
- An Anthropic API key **only** for manual analysis, enabled real background
  analysis, or an explicitly selected live test or measurement. Offline tests,
  builds, and the mock background detector need no key.

## Install and build

```bash
git clone https://github.com/XiaoyuZhou000/TechnicalCredit.git
cd TechnicalCredit
npm ci
npm run compile
```

`npm run compile` type-checks, lints, and bundles the extension into `dist/`.
To use Claude, put `ANTHROPIC_API_KEY=your-key` in a local `.env` file in the
repository root, or set `ANTHROPIC_API_KEY` in your shell. The `.env` value takes
precedence. `.env` is ignored by Git; keep the key out of commits and reports.

## Run the extension

1. Open the repository in VS Code. Install the recommended esbuild Problem
   Matchers extension if prompted.
2. Press **F5** and choose **Run Extension**. This starts the watch build and
   opens an **Extension Development Host** window.
3. In that new window, open a Java file. For manual analysis, put the cursor
   inside a class, interface, method, or field, then choose **Analyse for TC**
   from the editor menu. This makes live Claude requests and requires a key.
4. If suggestions appear, use their CodeLens to **Preview**, **Accept**, or
   **Dismiss** each one. A construct with no detected credit gets no suggestion.

The extension also observes open Java files after edits settle. Its default
`technicalcredit.background.detector` is `mock`, which works offline. Set it to
`real` in **user settings** to use Claude, then run **Technical Credit: Enable Live
Background Analysis** in the Command Palette for that workspace. Live background
analysis is off until enabled; the workspace must be trusted and a key must be
available. **Disable Live Background Analysis** stops new paid work and cancels
running real-mode analyses. **Retry Live Background Analysis** rechecks the key
and usage state after a failure. The status page (**Technical Credit: Show
Background Status**) and **Technical Credit (Background)** output channel show
what happened and why work is waiting.

Background analysis has a rolling 24-hour limit of 400 analyses and 3,200
Claude requests, shared across extension windows. It reserves capacity before
starting; a file with more than three top-level types is skipped in real mode.
The status page shows the current allowance and any rate-limit or key failure.

To include direct imports as read-only context, set
`technicalcredit.background.analysisScope` to `oneHopImports` in user settings.
The default `currentFile` uses only the open file. One-hop mode summarizes at
most eight directly imported workspace Java files; imported files are context,
not separate targets or edited outputs. Set
`technicalcredit.background.mftcApplicability` to `backgroundAndManual` if the
same context should also apply to **Analyse for TC**; the default is
`backgroundOnly`. Suggestions and inserted comments record `single-file`,
`multi-file`, or `single-file (no usable imports)` as appropriate. See
[ARCHITECTURE.md](ARCHITECTURE.md) for scheduling, caching, stale-result guards,
and the detailed one-hop rules.

## Test the system

From the repository root:

```bash
npm test
npm run tsc:check
npm run lint:check
npm run format:check
```

`npm test` runs the offline Jest suites, including end-to-end background,
preview, and one-hop tests. It excludes live heuristic tests and guards against
loading the real Claude client, so it needs no key or network access. TypeScript,
lint, and formatting checks are separate; `npm run compile` includes the first
two plus bundling.

`npm run test:live` runs the live heuristic tests under
`src/test/creational/`. It sends real, billed API requests and needs a valid
key. Those fixtures currently cover the prototype heuristic; see
[ARCHITECTURE.md](ARCHITECTURE.md) for known test limitations. The
`measure:live*` scripts also make billed requests and require explicit
`TC_LIVE_MEASURE=1` and a bounded `TC_LIVE_BUDGET`; their protocols and previous
results are documented under [measurements/](measurements/).

## Data and evidence

The repository includes the resources needed to reproduce the offline checks:

| Resource                                                           | How to use it                                                                                                                                                                                                                          |
| ------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`src/test/background/fixtures/`](src/test/background/fixtures/)   | Open Java examples in the Extension Development Host, or run `npm test` for scripted scenarios. `onehop/` contains an open target and direct imports for cross-file checks.                                                            |
| [`src/test/measurement/fixtures/`](src/test/measurement/fixtures/) | Inputs for the opt-in live measurement scripts; read the related protocol before running a billed measurement.                                                                                                                         |
| [`measurements/`](measurements/)                                   | Recorded latency, control, and one-hop results. Start with [`ba-15a-latency.md`](measurements/ba-15a-latency.md) and [`mftc-24-live-one-hop.md`](measurements/mftc-24-live-one-hop.md); JSON files hold the accompanying measurements. |
| [`ARCHITECTURE.md`](ARCHITECTURE.md)                               | Design decisions, verification mapping, and known limitations.                                                                                                                                                                         |

Recorded measurements are evidence from their stated runs, not inputs required
to install or test the extension. The live scripts use an Anthropic account and
can incur charges. Do not put API credentials or Java source from private
projects into measurement reports.

## Project layout

| Path                                   | Purpose                                                                            |
| -------------------------------------- | ---------------------------------------------------------------------------------- |
| `src/context/`                         | Tree-sitter Java parsing, construct context, and optional direct-import summaries. |
| `src/detection/` and `src/prompts/`    | Shared detection and category prompts.                                             |
| `src/comment/`                         | Previews, annotation formatting, and CodeLens actions.                             |
| `src/background/`                      | File events, scheduling, cache, live usage controls, suggestions, and status.      |
| `src/test/`                            | Offline tests, live heuristic tests, and Java fixtures.                            |
| `src/measurement/` and `measurements/` | Opt-in measurement code and recorded evidence.                                     |

Technical Credit is based on [Ian Gorton's article](https://cacm.acm.org/opinion/technical-credit/)
and the project's eight-category reference sheet. The extension currently
supports Java only. ADR matching reads Markdown records under a workspace
`docs/` directory when present.
