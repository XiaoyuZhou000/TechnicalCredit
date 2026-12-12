import type {
  DetectorInput,
  DetectorResult,
} from '@/background/detector/detector';
import { MockDetector } from '@/background/detector/mockDetector';
import {
  RealDetector,
  type RealDetectorOptions,
} from '@/background/detector/realDetector';
import { buildDependencyContext } from '@/context/dependencyContext/build';
import { DEFAULT_CONTEXT_LIMITS } from '@/context/dependencyContext/limits';
import { selectDependencies } from '@/context/dependencyContext/select';
import type {
  ContextSelection,
  DependencyContext,
} from '@/context/dependencyContext/types';
import { extractSummary } from '@/context/javaParser';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { ROOT } from '@/test/background/memoryWorkspace';
import { initParser } from '@/test/context/parserSetup';
import {
  AUDIT,
  ORDER,
  REPOSITORY,
  SERVICE,
  oneHopWorkspace,
  type OneHopWorkspace,
} from '@/test/context/oneHopWorkspace';
import {
  answer,
  candidate,
  createFakeClaude,
  type FakeClaude,
} from '@/test/detection/fakeClaude';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 20 US1 and US2: the real background detector with one-hop context, through a recording
 * fake client. The detector is told what to summarise; selecting it is the scheduler's (US4).
 */

beforeAll(() => {
  initParser();
});

const HEADING = 'Dependency context (read-only;';

function input(
  ws: OneHopWorkspace,
  dependencies?: ContextSelection,
): DetectorInput {
  const content = ws.files.get(SERVICE) ?? '';
  return {
    workspaceId: ROOT,
    fileUri: SERVICE,
    languageId: 'java',
    version: 1,
    contentHash: ws.hash(content),
    content,
    ...(dependencies === undefined ? {} : { dependencies }),
  };
}

function selectionOf(ws: OneHopWorkspace): ContextSelection {
  const { selection } = selectDependencies(
    { fileUri: SERVICE, contentHash: ws.hash(ws.files.get(SERVICE) ?? '') },
    'oneHopImports',
    ws.source,
    DEFAULT_CONTEXT_LIMITS,
  );
  if (selection === undefined) {
    throw new Error('expected a selection');
  }
  return selection;
}

function detectorFor(
  ws: OneHopWorkspace,
  claude: FakeClaude,
  options: { readonly withBuilder?: boolean } = {},
): { detector: RealDetector; builds: number[] } {
  const builds: number[] = [];
  const buildContext: RealDetectorOptions['buildContext'] = (
    selection,
    signal,
  ): Promise<DependencyContext | undefined> => {
    builds.push(selection.candidates.length);
    return buildDependencyContext(
      SERVICE,
      selection,
      {
        readText: ws.readText,
        hash: ws.hash,
        summarise: extractSummary,
        limits: DEFAULT_CONTEXT_LIMITS,
        log: () => {},
      },
      signal,
    );
  };
  return {
    builds,
    detector: new RealDetector({
      client: claude.client,
      adrsFor: () => [],
      clock: createFakeTimers(),
      fileNameOf: () => 'OrderService.java',
      ...(options.withBuilder === false ? {} : { buildContext }),
    }),
  };
}

function findingsOf(result: DetectorResult) {
  if (!result.ok) {
    throw new Error(`expected success, got ${JSON.stringify(result.failure)}`);
  }
  return result.output.findings;
}

const SCRIPT = { abstraction: answer(candidate('abstraction')) };

describe('one-hop context in the real detector (US1)', () => {
  it('sends the same context with every construct, and adds no request', async () => {
    const ws = await oneHopWorkspace();
    const withContext = createFakeClaude(SCRIPT);
    const plain = createFakeClaude(SCRIPT);
    await detectorFor(ws, withContext).detector.analyse(
      input(ws, selectionOf(ws)),
      new AbortController().signal,
    );
    await detectorFor(ws, plain).detector.analyse(
      input(ws),
      new AbortController().signal,
    );

    const heuristic = withContext.calls.filter((c) => c.kind === 'heuristic');
    // Two top-level types, eight heuristic calls each.
    expect(heuristic).toHaveLength(16);
    const sections = heuristic.map((c) =>
      c.user.slice(c.user.indexOf(HEADING)),
    );
    expect(sections.every((s) => s.startsWith(HEADING))).toBe(true);
    expect(new Set(sections).size).toBe(1);
    expect(sections[0]).toContain('File: domain/Order.java');
    expect(sections[0]).toContain('File: domain/OrderRepository.java');
    expect(withContext.calls).toHaveLength(plain.calls.length);
  });

  it('anchors findings exactly where the single-file run does', async () => {
    const ws = await oneHopWorkspace();
    const withContext = await detectorFor(
      ws,
      createFakeClaude(SCRIPT),
    ).detector.analyse(
      input(ws, selectionOf(ws)),
      new AbortController().signal,
    );
    const plain = await detectorFor(
      ws,
      createFakeClaude(SCRIPT),
    ).detector.analyse(input(ws), new AbortController().signal);
    expect(findingsOf(withContext).map((f) => f.line)).toEqual(
      findingsOf(plain).map((f) => f.line),
    );
    expect(findingsOf(withContext)).toHaveLength(2);
  });

  it('names what it summarised, and never reads a dependency of a dependency', async () => {
    const ws = await oneHopWorkspace();
    const result = await detectorFor(
      ws,
      createFakeClaude(SCRIPT),
    ).detector.analyse(
      input(ws, selectionOf(ws)),
      new AbortController().signal,
    );
    expect(result.ok && result.output.context).toEqual({
      scope: 'oneHopImports',
      summarised: [
        { uri: ORDER, contentHash: ws.index.entryOf(ORDER)?.contentHash },
        {
          uri: REPOSITORY,
          contentHash: ws.index.entryOf(REPOSITORY)?.contentHash,
        },
      ],
      omitted: { external: 1 },
      read: [
        { uri: ORDER, contentHash: ws.index.entryOf(ORDER)?.contentHash },
        {
          uri: REPOSITORY,
          contentHash: ws.index.entryOf(REPOSITORY)?.contentHash,
        },
      ],
      changed: 0,
      unreadable: 0,
    });
    expect(ws.readCount(AUDIT)).toBe(0);
  });

  it('builds the context once per analysis', async () => {
    const ws = await oneHopWorkspace();
    const { detector, builds } = detectorFor(ws, createFakeClaude(SCRIPT));
    await detector.analyse(
      input(ws, selectionOf(ws)),
      new AbortController().signal,
    );
    expect(builds).toEqual([2]);
  });
});

describe('the single-file path in the real detector (US2)', () => {
  it('sends exactly the single-file prompts without a selection, and builds nothing', async () => {
    const ws = await oneHopWorkspace();
    const withBuilder = createFakeClaude(SCRIPT);
    const withoutBuilder = createFakeClaude(SCRIPT);
    const { detector, builds } = detectorFor(ws, withBuilder);
    const result = await detector.analyse(
      input(ws),
      new AbortController().signal,
    );
    await detectorFor(ws, withoutBuilder, {
      withBuilder: false,
    }).detector.analyse(input(ws), new AbortController().signal);
    const prompts = (claude: FakeClaude) =>
      claude.calls.map((c) => [c.kind, c.category, c.system, c.user]);
    expect(prompts(withBuilder)).toEqual(prompts(withoutBuilder));
    expect(builds).toEqual([]);
    expect(result.ok && result.output.context).toBeUndefined();
    expect(ws.readCount(ORDER)).toBe(0);
  });

  it('leaves the mock detector’s output unchanged by a selection', async () => {
    const ws = await oneHopWorkspace();
    const timers = createFakeTimers();
    const mock = new MockDetector({ timers, delayMs: 0 });
    const run = (dependencies?: ContextSelection) => {
      const pending = mock.analyse(
        input(ws, dependencies),
        new AbortController().signal,
      );
      timers.advance(0);
      return pending;
    };
    const plain = await run();
    const withSelection = await run(selectionOf(ws));
    expect(withSelection).toEqual(plain);
    expect(withSelection.ok && withSelection.output.context).toBeUndefined();
  });
});
