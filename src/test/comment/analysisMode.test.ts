import {
  type AnalysisMode,
  hintLabel,
  markerLabel,
  modeOfResult,
} from '@/comment/analysisMode';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/** Card 25 (FR-001, FR-004, FR-007): the one rule every path uses to name a result's mode. */

describe('modeOfResult', () => {
  it.each<[string, Parameters<typeof modeOfResult>[0], AnalysisMode]>([
    [
      'a selection with no recorded count (mock, or an entry from before card 25)',
      { selected: true, summarised: undefined, requested: true },
      'multi-file',
    ],
    [
      'a selection that summarised nothing',
      { selected: true, summarised: 0, requested: true },
      'single-file-no-imports',
    ],
    [
      'a selection that summarised one file',
      { selected: true, summarised: 1, requested: true },
      'multi-file',
    ],
    [
      'a selection that summarised three files',
      { selected: true, summarised: 3, requested: true },
      'multi-file',
    ],
    [
      'no selection, context requested',
      { selected: false, requested: true },
      'single-file-no-imports',
    ],
    [
      'no selection, context not requested',
      { selected: false, requested: false },
      'single-file',
    ],
    [
      'no selection ignores a stray count',
      { selected: false, summarised: 2, requested: false },
      'single-file',
    ],
  ])('%s', (_, input, expected) => {
    expect(modeOfResult(input)).toBe(expected);
  });
});

describe('labels', () => {
  it.each<[AnalysisMode, string]>([
    ['multi-file', 'multi-file'],
    ['single-file', 'single-file'],
    ['single-file-no-imports', 'single-file (no usable imports)'],
  ])('%s reads %s in the marker and the hint', (mode, label) => {
    expect(markerLabel(mode)).toBe(label);
    expect(hintLabel(mode)).toBe(label);
  });
});
