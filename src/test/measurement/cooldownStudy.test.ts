import * as fs from 'fs';
import * as path from 'path';

import {
  FILE_PROFILES,
  pausesOf,
  runCooldownStudy,
  STUDY_COOLDOWNS_MS,
  STUDY_FILE,
  studyRow,
  studyTableJson,
} from '@/measurement/cooldownStudy';
import { sha8Of } from '@/measurement/replay';
import { STUDY_TRACES, TRACES, type EditTrace } from '@/measurement/traces';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 15A, review of PR #19: candidate cooldowns compared on the time from a pause in editing
 * until a current result, with requests and tokens. Offline and deterministic.
 */

const REPO_ROOT = path.join(__dirname, '../../..');

function trace(name: string): EditTrace {
  const found = STUDY_TRACES.find((t) => t.name === name);
  if (found === undefined) {
    throw new Error(`no trace ${name}`);
  }
  return found;
}

const ONE_TYPE = FILE_PROFILES[0];

describe('pausesOf', () => {
  test('a pause is a change with 10 s or more before the next change, or the last change', () => {
    expect(pausesOf(trace('undo-back'))).toEqual([
      { atMs: 0, sha8: sha8Of('A'), untilMs: 14_000 },
      { atMs: 16_000, sha8: sha8Of('A'), untilMs: Number.POSITIVE_INFINITY },
    ]);
  });

  test('saves are not changes', () => {
    expect(pausesOf(trace('save-heavy')).map((p) => p.atMs)).toEqual([55_000]);
  });
});

describe('studyRow, checked by hand', () => {
  /*
   * undo-back, 1-type file (8.819 s), cooldown 30 s: A is analysed 3–11.819 s, so the first
   * pause waits 11.819 s. Back to A at 16 s: its quiet period ends at 19 s and the cache answers
   * during the cooldown, so 3 s. One call, 8 requests.
   */
  test('undo-back alone at 30 s: 11.8 s then 3 s, one call', async () => {
    const row = await studyRow(ONE_TYPE, 30_000, [trace('undo-back')]);

    expect(row.perPause.map((p) => p.toCurrentMs)).toEqual([11_819, 3000]);
    expect(row).toMatchObject({
      calls: 1,
      requests: 8,
      inputTokens: 7914,
      outputTokens: 1734,
      pauses: 2,
      served: 2,
      medianToCurrentMs: (11_819 + 3000) / 2,
      worstToCurrentMs: 11_819,
    });
  });

  test('requests and tokens scale with the number of types', async () => {
    const three = FILE_PROFILES[1];
    const row = await studyRow(three, 30_000, [trace('undo-back')]);

    expect(row.requests).toBe(row.calls * 3 * 8);
    expect(row.inputTokens).toBe(row.calls * 3 * 7914);
  });
});

describe('runCooldownStudy', () => {
  test('covers both file profiles and every candidate cooldown, 0 to 60 s', async () => {
    const table = await runCooldownStudy();

    expect(STUDY_COOLDOWNS_MS).toEqual(
      expect.arrayContaining([0, 10_000, 30_000]),
    );
    expect(table.rows).toHaveLength(
      FILE_PROFILES.length * STUDY_COOLDOWNS_MS.length,
    );
    expect(STUDY_TRACES.length).toBe(TRACES.length + 1);
    for (const row of table.rows) {
      expect(row.served).toBeLessThanOrEqual(row.pauses);
    }
  });

  test('is deterministic', async () => {
    expect(studyTableJson(await runCooldownStudy())).toBe(
      studyTableJson(await runCooldownStudy()),
    );
  });

  test(`the committed ${STUDY_FILE} matches a fresh run (UPDATE_REPLAY=1 rewrites it)`, async () => {
    const file = path.join(REPO_ROOT, STUDY_FILE);
    const fresh = studyTableJson(await runCooldownStudy());
    if (process.env.UPDATE_REPLAY === '1') {
      fs.writeFileSync(file, fresh);
    }
    expect(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n')).toBe(fresh);
  });
});
