import { performance } from 'perf_hooks';

import {
  analysisFingerprint,
  type FingerprintedContext,
} from '@/context/dependencyContext/fingerprint';

/** Card 21: the analysis fingerprint (FR-002 to FR-005, SC-001, SC-006, SC-007). */

const A = 'a'.repeat(64);
const B1 = '1'.repeat(64);
const B2 = '2'.repeat(64);
const C = 'c'.repeat(64);
const V = 'ctx-0123456789abcdef';

function context(
  overrides: Partial<FingerprintedContext> = {},
): FingerprintedContext {
  return {
    candidates: [
      { uri: 'file:///w/domain/B.java', contentHash: B1 },
      { uri: 'file:///w/domain/C.java', contentHash: C },
    ],
    omitted: { external: 1 },
    indexIncomplete: false,
    ...overrides,
  };
}

describe('analysisFingerprint', () => {
  it('is the content hash itself without context (FR-002)', () => {
    expect(analysisFingerprint(A, undefined, V)).toBe(A);
  });

  it('is 64 lowercase hex with context, and never the content hash (FR-003, FR-005)', () => {
    const fp = analysisFingerprint(A, context(), V);
    expect(fp).toMatch(/^[0-9a-f]{64}$/);
    expect(fp).not.toBe(A);
  });

  it('gives the same value for the same inputs (SC-006)', () => {
    expect(analysisFingerprint(A, context(), V)).toBe(
      analysisFingerprint(A, context(), V),
    );
  });

  it('separates A+B1 from A+B2 (SC-001)', () => {
    const b2 = context({
      candidates: [
        { uri: 'file:///w/domain/B.java', contentHash: B2 },
        { uri: 'file:///w/domain/C.java', contentHash: C },
      ],
    });
    expect(analysisFingerprint(A, context(), V)).not.toBe(
      analysisFingerprint(A, b2, V),
    );
  });

  it('ignores the order the dependencies were selected in (US1.4)', () => {
    const reversed = context({
      candidates: [...context().candidates].reverse(),
    });
    expect(analysisFingerprint(A, reversed, V)).toBe(
      analysisFingerprint(A, context(), V),
    );
  });

  it.each<[string, () => string]>([
    ['A’s content hash', () => analysisFingerprint(B2, context(), V)],
    [
      'the context version',
      () => analysisFingerprint(A, context(), 'ctx-other'),
    ],
    [
      'a dependency URI',
      () =>
        analysisFingerprint(
          A,
          context({
            candidates: [
              { uri: 'file:///w/domain/D.java', contentHash: B1 },
              { uri: 'file:///w/domain/C.java', contentHash: C },
            ],
          }),
          V,
        ),
    ],
    [
      'an omission count',
      () => analysisFingerprint(A, context({ omitted: { external: 2 } }), V),
    ],
    [
      'an omission reason',
      () => analysisFingerprint(A, context({ omitted: { unresolved: 1 } }), V),
    ],
    [
      'the index-complete flag',
      () => analysisFingerprint(A, context({ indexIncomplete: true }), V),
    ],
    [
      'the selected set',
      () =>
        analysisFingerprint(
          A,
          context({ candidates: context().candidates.slice(0, 1) }),
          V,
        ),
    ],
  ])('changes when %s changes', (_, other) => {
    expect(other()).not.toBe(analysisFingerprint(A, context(), V));
  });

  it('ignores zero counts, so an empty omission and an absent one agree', () => {
    expect(
      analysisFingerprint(
        A,
        context({ omitted: { external: 1, budget: 0 } }),
        V,
      ),
    ).toBe(analysisFingerprint(A, context(), V));
  });

  it('takes under 1 ms for 8 dependencies (SC-007)', () => {
    const eight = context({
      candidates: Array.from({ length: 8 }, (_, i) => ({
        uri: `file:///w/svc/S${i}.java`,
        contentHash: String(i).repeat(64),
      })),
    });
    analysisFingerprint(A, eight, V);
    const runs = 1000;
    const started = performance.now();
    for (let i = 0; i < runs; i++) {
      analysisFingerprint(A, eight, V);
    }
    expect((performance.now() - started) / runs).toBeLessThan(1);
  });
});
