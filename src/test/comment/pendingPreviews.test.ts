import {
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
