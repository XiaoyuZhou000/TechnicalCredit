import { currentFingerprintInputs } from '@/background/detector/fingerprint';
import { buildContextFromSource, type TcContext } from '@/context/buildContext';
import type {
  DependencyContext,
  DependencySummary,
} from '@/context/dependencyContext/types';
import { createUserPrompt } from '@/prompts/userPrompts';
import { initParser } from '@/test/context/parserSetup';
import { fixtureText } from '@/test/context/oneHopWorkspace';

/**
 * Card 20: the dependency section of the heuristic user prompt (FR-017 to FR-021, research R6).
 * Asserted with `startsWith`, `indexOf` and patterns, never a snapshot, so no fixture source
 * ends up in a snapshot (constitution VI).
 */

let CONTEXT: TcContext;

beforeAll(async () => {
  initParser();
  const context = await buildContextFromSource(
    fixtureText('app/OrderService.java'),
    6,
    0,
    'java',
    '/w/app/OrderService.java',
  );
  if (context === null) {
    throw new Error('no context for the fixture');
  }
  CONTEXT = context;
});

function summary(path: string, lines: readonly string[]): DependencySummary {
  return {
    uri: `file:///w/${path}`,
    contentHash: 'a'.repeat(64),
    path,
    lines,
    droppedMembers: 0,
  };
}

const DEPS: DependencyContext = {
  summaries: [
    summary('domain/Order.java', ['package domain;', 'public class Order']),
    summary('domain/OrderRepository.java', [
      'package domain;',
      'public interface OrderRepository',
    ]),
  ],
  omitted: {},
  partial: false,
  chars: 0,
  changed: 0,
  unreadable: 0,
  read: [],
};

const HEADING =
  'Dependency context (read-only; analyse only the construct above, and report no finding for these files):';

describe('with context (US1)', () => {
  it('appends one section after the class source, leaving the rest unchanged', () => {
    const plain = createUserPrompt(CONTEXT);
    const withDeps = createUserPrompt(CONTEXT, DEPS);
    expect(withDeps.startsWith(plain)).toBe(true);
    const section = withDeps.slice(plain.length);
    expect(section.startsWith(`\n${HEADING}\n`)).toBe(true);
    expect(withDeps.indexOf(HEADING)).toBeGreaterThan(
      withDeps.indexOf('Class source:'),
    );
    expect(withDeps.split(HEADING)).toHaveLength(2);
  });

  it('gives one block per summary, in order', () => {
    const section = createUserPrompt(CONTEXT, DEPS);
    const order = section.indexOf('File: domain/Order.java\npackage domain;');
    const repository = section.indexOf(
      'File: domain/OrderRepository.java\npackage domain;',
    );
    expect(order).toBeGreaterThan(0);
    expect(repository).toBeGreaterThan(order);
  });
});

describe('without context (US2)', () => {
  it('is the single-file prompt, byte for byte', () => {
    expect(createUserPrompt(CONTEXT, undefined)).toBe(
      createUserPrompt(CONTEXT),
    );
    expect(createUserPrompt(CONTEXT)).not.toContain('Dependency context');
  });

  it('leaves the detector fingerprint’s prompt sample without a dependency section', () => {
    expect(currentFingerprintInputs().userPromptSample).not.toContain(
      'Dependency context',
    );
  });
});

describe('omissions (US3)', () => {
  const PARTIAL =
    'This context is partial: the construct may depend on code not shown here.';

  it('lists omissions in order and says the context is partial', () => {
    const prompt = createUserPrompt(CONTEXT, {
      ...DEPS,
      omitted: { budget: 2, external: 1 },
      partial: true,
    });
    expect(prompt).toContain('\nOmitted: external=1 budget=2\n');
    expect(prompt.endsWith(`\n${PARTIAL}`)).toBe(true);
  });

  it('says neither when nothing was left out', () => {
    const prompt = createUserPrompt(CONTEXT, DEPS);
    expect(prompt).not.toContain('Omitted:');
    expect(prompt).not.toContain(PARTIAL);
  });

  it('says it is partial when a summary was cut short, with nothing omitted', () => {
    const prompt = createUserPrompt(CONTEXT, { ...DEPS, partial: true });
    expect(prompt).not.toContain('Omitted:');
    expect(prompt).toContain(PARTIAL);
  });
});
