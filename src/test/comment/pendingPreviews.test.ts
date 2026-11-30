import {
  lineAfterRemoving,
  previewIntact,
  PendingPreviews,
  type PendingChange,
  type PendingResolution,
  type TextChange,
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

  it('dismisses an item: returns the lines to delete, and later items in that file move once the deletion is reported', () => {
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
    // Nothing moves until the deletion happens.
    expect(previews.itemsFor(A)).toEqual([
      { id: 'id-2', uri: A, start: 7, end: 8 },
    ]);
    previews.applyChanges(A, [deleteLines(4, 6)]);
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
    // Each Dismiss's deletion is reported as the editor would.
    previews.dismiss(ids[1]);
    previews.applyChanges(A, [deleteLines(5, 6)]); // later items move up by 2
    previews.accept(ids[2]); // stays as text: nothing moves
    previews.dismiss(ids[0]);
    previews.applyChanges(A, [deleteLines(2, 4)]); // later items move up by 3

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

describe('PendingPreviews: following the document (PR #22 review)', () => {
  const PREVIEW = ['// TC preview', '// second line'];

  function tracked() {
    const run = setup();
    const [id] = run.previews.add(A, [{ start: 1, end: 2, lines: PREVIEW }]);
    return { ...run, id };
  }

  it('moves a preview for lines inserted or removed above it', () => {
    const { previews, id, resolved } = tracked();
    // Three lines typed at the top.
    expect(
      previews.applyChanges(A, [insertAt(0, 0, 'a\nb\nc\n')]).changed,
    ).toBe(true);
    expect(previews.itemsFor(A)).toMatchObject([{ id, start: 4, end: 5 }]);

    // Enter pressed at the end of the line just above it.
    previews.applyChanges(A, [insertAt(3, 7, '\n')]);
    expect(previews.itemsFor(A)).toMatchObject([{ id, start: 5, end: 6 }]);

    // The four lines above it deleted, up to its first column.
    previews.applyChanges(A, [deleteLines(0, 4)]);
    expect(previews.itemsFor(A)).toMatchObject([{ id, start: 0, end: 1 }]);
    expect(resolved).toEqual([]);
  });

  it('ignores edits below it, and on the line right after it', () => {
    const { previews, id } = tracked();
    const result = previews.applyChanges(A, [
      insertAt(3, 0, 'int x;\n'),
      insertAt(9, 4, 'y'),
    ]);
    expect(result).toEqual({ changed: false, invalidated: [] });
    expect(previews.itemsFor(A)).toMatchObject([{ id, start: 1, end: 2 }]);
  });

  it('moves for a whole line inserted at its first column, but is touched by text joined onto it', () => {
    const moved = tracked();
    moved.previews.applyChanges(A, [insertAt(1, 0, 'int x;\n')]);
    expect(moved.previews.itemsFor(A)).toMatchObject([{ start: 2, end: 3 }]);

    const joined = tracked();
    joined.previews.applyChanges(A, [insertAt(1, 0, 'x')]);
    expect(joined.previews.itemsFor(A)).toEqual([]);

    // Deleting the line break above it joins the line above onto its first line.
    const merged = tracked();
    merged.previews.applyChanges(A, [
      {
        startLine: 0,
        startCharacter: 5,
        endLine: 1,
        endCharacter: 0,
        text: '',
      },
    ]);
    expect(merged.previews.itemsFor(A)).toEqual([]);
  });

  it('invalidates a preview whose insertion was undone, and reports no pending previews', () => {
    const { previews, id, resolved, changes } = tracked();
    const result = previews.applyChanges(A, [deleteLines(1, 2)]);

    expect(result.invalidated.map((item) => item.id)).toEqual([id]);
    expect(previews.itemsFor(A)).toEqual([]);
    expect(resolved).toEqual([{ id, uri: A, outcome: 'invalidated' }]);
    expect(changes.at(-1)).toEqual({ uri: A, count: 0 });
    // A later Dismiss finds nothing, so it deletes nothing.
    expect(previews.dismiss(id)).toBeUndefined();
  });

  it('invalidates a preview an edit touches anywhere inside it', () => {
    const { previews, id } = tracked();
    const result = previews.applyChanges(A, [
      {
        startLine: 2,
        startCharacter: 3,
        endLine: 2,
        endCharacter: 3,
        text: 'x',
      },
    ]);
    expect(result.invalidated.map((item) => item.id)).toEqual([id]);
  });

  it('never re-attaches to an identical block the engineer kept: Undo then Dismiss deletes nothing', () => {
    // An accepted block at lines 1–2, then the same text previewed again at lines 4–5.
    const { previews, resolved } = setup();
    let lines = [
      'package demo;',
      ...PREVIEW,
      'class A {}',
      ...PREVIEW,
      'class B {}',
    ];
    const [id] = previews.add(A, [{ start: 4, end: 5, lines: PREVIEW }]);

    // Undo removes the new preview's lines; the accepted block is untouched.
    lines = [...lines.slice(0, 4), ...lines.slice(6)];
    previews.applyChanges(A, [deleteLines(4, 5)]);
    expect(resolved).toEqual([{ id, uri: A, outcome: 'invalidated' }]);

    // The identical accepted block passes the text check at its own lines, but no pending
    // preview points there, so Dismiss has nothing to delete.
    expect(previews.dismiss(id)).toBeUndefined();
    expect(previews.verify(A, lines)).toEqual({
      changed: false,
      invalidated: [],
    });
    expect(lines.slice(1, 3)).toEqual(PREVIEW);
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

  it('keeps the exact-text check as the final guard, without searching elsewhere', () => {
    const item = { id: 'x', uri: A, start: 1, end: 2, lines: PREVIEW };
    expect(previewIntact(['a', ...PREVIEW], item)).toBe(true);
    expect(previewIntact(['a', 'int x;', 'int y;'], item)).toBe(false);
    expect(previewIntact(['a'], item)).toBe(false);

    // The same text one line lower is not this preview.
    const { previews, id } = tracked();
    const result = previews.verify(A, ['a', 'b', ...PREVIEW]);
    expect(result.invalidated.map((i) => i.id)).toEqual([id]);
  });

  it("leaves other files' previews alone", () => {
    const { previews } = tracked();
    const [b] = previews.add(B, [{ start: 0, end: 1, lines: PREVIEW }]);
    previews.applyChanges(A, [deleteLines(0, 2)]);
    expect(previews.itemsFor(B)).toMatchObject([{ id: b, start: 0 }]);
  });
});

describe('PendingPreviews: holding a file while it is re-previewed (PR #22 review)', () => {
  it('reports a pending preview for the whole replacement, then the final count once', () => {
    const { previews, changes } = setup();
    previews.add(A, [{ start: 1, end: 2 }]);
    changes.length = 0;

    previews.beginReplace(A);
    previews.dismissFile(A, 'replaced');
    previews.add(A, [
      { start: 1, end: 2 },
      { start: 3, end: 4 },
    ]);
    expect(changes).toEqual([{ uri: A, count: 2 }]);

    previews.endReplace(A);
    expect(changes).toEqual([
      { uri: A, count: 2 },
      { uri: A, count: 2 },
    ]);
    expect(changes.some((c) => c.count === 0)).toBe(false);
  });

  it('holds a file with no previews yet, and releases it if the replacement fails', () => {
    const { previews, changes } = setup();
    previews.beginReplace(A);
    expect(changes).toEqual([{ uri: A, count: 1 }]);
    // The insert failed: nothing was added.
    previews.endReplace(A);
    expect(changes.at(-1)).toEqual({ uri: A, count: 0 });
  });

  it('nests, and leaves other files reporting as usual', () => {
    const { previews, changes } = setup();
    previews.beginReplace(A);
    previews.beginReplace(A);
    previews.add(B, [{ start: 0, end: 0 }]);
    previews.endReplace(A);
    expect(changes).toEqual([
      { uri: A, count: 1 },
      { uri: B, count: 1 },
    ]);
    previews.endReplace(A);
    expect(changes.at(-1)).toEqual({ uri: A, count: 0 });
    previews.endReplace(A);
    expect(changes).toHaveLength(3);
  });
});

/** A reported insert of `text` at a position. */
function insertAt(line: number, character: number, text: string): TextChange {
  return {
    startLine: line,
    startCharacter: character,
    endLine: line,
    endCharacter: character,
    text,
  };
}

/** A reported deletion of whole lines `start`..`end`, line breaks included. */
function deleteLines(start: number, end: number): TextChange {
  return {
    startLine: start,
    startCharacter: 0,
    endLine: end + 1,
    endCharacter: 0,
    text: '',
  };
}
