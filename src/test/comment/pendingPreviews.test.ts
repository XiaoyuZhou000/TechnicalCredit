import {
  lineAfterRemoving,
  previewIntact,
  PendingPreviews,
  type PendingChange,
  type PendingResolution,
} from '@/comment/pendingPreviews';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 17 (ARCHITECTURE.md, "Background suggestions (card 17)"): the labeling UI's pending
 * previews as a vscode-free model, so its per-file rules are tested offline.
 */

const A = 'file:///w/A.java';
const B = 'file:///w/B.java';

function setup() {
  let next = 0;
  const previews = new PendingPreviews(() => `id-${++next}`);
  const resolved: PendingResolution[] = [];
  const changes: PendingChange[] = [];
  previews.onResolved((r) => resolved.push(r));
  previews.onPending((c) => changes.push(c));
  return { previews, resolved, changes };
}

describe('PendingPreviews', () => {
  it('adds items for one file with their line ranges, and returns their ids', () => {
    const { previews, changes } = setup();
    const ids = previews.add(A, [
      { start: 4, end: 6 },
      { start: 7, end: 8 },
    ]);
    expect(ids).toEqual(['id-1', 'id-2']);
    expect(previews.itemsFor(A)).toEqual([
      { id: 'id-1', uri: A, start: 4, end: 6 },
      { id: 'id-2', uri: A, start: 7, end: 8 },
    ]);
    expect(changes).toEqual([{ uri: A, count: 2 }]);
  });

  it('accepts an item: it leaves the list, and the others keep their ranges', () => {
    const { previews, resolved, changes } = setup();
    const [first] = previews.add(A, [
      { start: 4, end: 6 },
      { start: 7, end: 8 },
    ]);
    expect(previews.accept(first)).toEqual({
      id: 'id-1',
      uri: A,
      start: 4,
      end: 6,
    });
    expect(previews.itemsFor(A)).toEqual([
      { id: 'id-2', uri: A, start: 7, end: 8 },
    ]);
    expect(resolved).toEqual([{ id: 'id-1', uri: A, outcome: 'accepted' }]);
    expect(changes.at(-1)).toEqual({ uri: A, count: 1 });
  });

  it('dismisses an item: returns the lines to delete and shifts only later items in that file', () => {
    const { previews, resolved } = setup();
    const [first] = previews.add(A, [
      { start: 4, end: 6 },
      { start: 7, end: 8 },
    ]);
    previews.add(B, [{ start: 10, end: 11 }]);

    expect(previews.dismiss(first)).toEqual({
      item: { id: 'id-1', uri: A, start: 4, end: 6 },
      deleteLines: { start: 4, end: 6 },
    });
    expect(previews.itemsFor(A)).toEqual([
      { id: 'id-2', uri: A, start: 4, end: 5 },
    ]);
    expect(previews.itemsFor(B)).toEqual([
      { id: 'id-3', uri: B, start: 10, end: 11 },
    ]);
    expect(resolved).toEqual([{ id: 'id-1', uri: A, outcome: 'dismissed' }]);
  });

  it('dismisses one file at once without touching another', () => {
    const { previews, changes } = setup();
    previews.add(A, [{ start: 1, end: 2 }]);
    previews.add(B, [{ start: 3, end: 4 }]);
    expect(previews.dismissFile(A).map((i) => i.id)).toEqual(['id-1']);
    expect(previews.itemsFor(A)).toEqual([]);
    expect(previews.itemsFor(B)).toHaveLength(1);
    expect(changes.at(-1)).toEqual({ uri: A, count: 0 });
  });

  it('reports items removed for a new preview as replaced, not dismissed', () => {
    const { previews, resolved } = setup();
    previews.add(A, [{ start: 1, end: 2 }]);
    previews.dismissFile(A, 'replaced');
    expect(resolved).toEqual([{ id: 'id-1', uri: A, outcome: 'replaced' }]);
  });

  it('ignores unknown ids', () => {
    const { previews, resolved } = setup();
    expect(previews.accept('nope')).toBeUndefined();
    expect(previews.dismiss('nope')).toBeUndefined();
    expect(resolved).toEqual([]);
  });

  it('keeps notifying the others when a listener throws', () => {
    const { previews } = setup();
    const heard = jest.fn();
    previews.onPending(() => {
      throw new Error('listener failed');
    });
    previews.onPending(heard);
    previews.add(A, [{ start: 0, end: 0 }]);
    expect(heard).toHaveBeenCalledTimes(1);
  });
});

describe('PendingPreviews: per file (card 17 US4)', () => {
  it('keeps every range in a file correct across mixed accepts and dismisses', () => {
    const { previews } = setup();
    const ids = previews.add(A, [
      { start: 2, end: 4 },
      { start: 5, end: 6 },
      { start: 7, end: 9 },
      { start: 10, end: 10 },
    ]);
    previews.dismiss(ids[1]); // 2 lines gone: later items move up by 2
    previews.accept(ids[2]); // stays as text: nothing moves
    previews.dismiss(ids[0]); // 3 lines gone: later items move up by 3

    expect(previews.itemsFor(A)).toEqual([
      { id: ids[3], uri: A, start: 5, end: 5 },
    ]);
  });

  it('leaves another file untouched whatever happens in this one', () => {
    const { previews } = setup();
    const [a1, a2] = previews.add(A, [
      { start: 0, end: 1 },
      { start: 2, end: 3 },
    ]);
    previews.add(B, [{ start: 0, end: 1 }]);
    const before = previews.itemsFor(B);

    previews.dismiss(a1);
    previews.accept(a2);
    previews.add(A, [{ start: 0, end: 0 }]);
    previews.dismissFile(A);

    expect(previews.itemsFor(B)).toEqual(before);
  });

  it('moves an insert line up by the lines of removed previews above it', () => {
    const removed = [
      { id: 'x', uri: A, start: 1, end: 3 },
      { id: 'y', uri: A, start: 10, end: 11 },
    ];
    expect(lineAfterRemoving(removed, 8)).toBe(5);
    expect(lineAfterRemoving(removed, 2)).toBe(2);
    expect(lineAfterRemoving([], 8)).toBe(8);
  });
});

describe('PendingPreviews: keeping previews true to the document (PR #22 review)', () => {
  const PREVIEW = ['// TC preview', '// second line'];
  /** A document of `before` code lines, the preview, then `after` code lines. */
  const doc = (before: string[], after: string[] = ['class A {}']) => [
    ...before,
    ...PREVIEW,
    ...after,
  ];

  function tracked() {
    const run = setup();
    const [id] = run.previews.add(A, [{ start: 1, end: 2, lines: PREVIEW }]);
    return { ...run, id };
  }

  it('follows a preview when lines are inserted or removed above it', () => {
    const { previews, id, resolved } = tracked();
    expect(previews.reconcile(A, doc(['a', 'b', 'c'])).changed).toBe(true);
    expect(previews.itemsFor(A)).toMatchObject([{ id, start: 3, end: 4 }]);

    previews.reconcile(A, doc([]));
    expect(previews.itemsFor(A)).toMatchObject([{ id, start: 0, end: 1 }]);
    expect(resolved).toEqual([]);
  });

  it('reports no change when the preview is where it was', () => {
    const { previews, changes } = tracked();
    expect(previews.reconcile(A, doc(['a']))).toEqual({
      changed: false,
      invalidated: [],
    });
    expect(changes).toHaveLength(1);
  });

  it('invalidates a preview whose insertion was undone, and reports no pending previews', () => {
    const { previews, id, resolved, changes } = tracked();
    const undone = ['a', 'class A {}'];
    const result = previews.reconcile(A, undone);

    expect(result.invalidated.map((item) => item.id)).toEqual([id]);
    expect(previews.itemsFor(A)).toEqual([]);
    expect(resolved).toEqual([{ id, uri: A, outcome: 'invalidated' }]);
    expect(changes.at(-1)).toEqual({ uri: A, count: 0 });
    // A later Dismiss finds nothing, so it deletes nothing.
    expect(previews.dismiss(id)).toBeUndefined();
  });

  it('invalidates a preview whose text was edited', () => {
    const { previews, id } = tracked();
    const edited = ['a', '// TC preview', '// my own note', 'class A {}'];
    expect(previews.reconcile(A, edited).invalidated.map((i) => i.id)).toEqual([
      id,
    ]);
  });

  it('drops every preview of a closed document; after reopening, Dismiss deletes nothing', () => {
    const { previews, id, resolved, changes } = tracked();
    previews.dismissFile(A, 'invalidated');
    expect(resolved).toEqual([{ id, uri: A, outcome: 'invalidated' }]);
    expect(changes.at(-1)).toEqual({ uri: A, count: 0 });

    // Reopened without the preview text: the old id and range mean nothing now.
    expect(previews.dismiss(id)).toBeUndefined();
    expect(previews.itemsFor(A)).toEqual([]);
  });

  it('checks the exact text before a delete', () => {
    const item = { id: 'x', uri: A, start: 1, end: 2, lines: PREVIEW };
    expect(previewIntact(doc(['a']), item)).toBe(true);
    // After a close-without-saving and reopen, real code sits at the recorded range.
    expect(previewIntact(['a', 'int x;', 'int y;', 'class A {}'], item)).toBe(
      false,
    );
    expect(previewIntact(['a'], item)).toBe(false);
  });

  it('keeps two identical previews apart, each at its own nearest match', () => {
    const { previews } = setup();
    const [first, second] = previews.add(A, [
      { start: 1, end: 2, lines: PREVIEW },
      { start: 3, end: 4, lines: PREVIEW },
    ]);
    previews.reconcile(A, ['new', 'a', ...PREVIEW, ...PREVIEW, 'class A {}']);
    expect(previews.itemsFor(A)).toMatchObject([
      { id: first, start: 2 },
      { id: second, start: 4 },
    ]);
  });

  it("leaves other files' previews alone", () => {
    const { previews } = tracked();
    const [b] = previews.add(B, [{ start: 0, end: 1, lines: PREVIEW }]);
    previews.reconcile(A, ['class A {}']);
    expect(previews.itemsFor(B)).toMatchObject([{ id: b, start: 0 }]);
  });
});
