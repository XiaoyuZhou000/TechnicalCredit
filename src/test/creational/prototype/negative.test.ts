import * as path from 'path';

import { analyseConstruct } from '@/test/support/analyseLive';
import type { HeuristicCategory } from '@/prompts/heuristics';

/**
 * Creational: Prototype — Negative Tests
 *
 * Looking for: an interface/abstract class that declares a clone() method
 * returning its own type, implemented by concrete classes that copy an
 * existing instance instead of being built from scratch.
 */
jest.setTimeout(60_000);
const MOCK_FILE = path.join(__dirname, 'Negative.java');

// Skipped until a real `prototype` heuristic exists: 'prototype' is not in
// HEURISTIC_CATEGORIES (src/prompts/heuristics/index.ts), so these calls would
// run against a broken prompt and their result means nothing. Whether to add
// the heuristic or re-point the tests is the TC-12 author's call.
const CATEGORY = 'prototype' as HeuristicCategory;

describe('Prototype: negative', () => {
  test.skip('ContactCard → not TC (copy constructor + snapshot() returning an unrelated type, no clone() contract)', async () => {
    const result = await analyseConstruct('ContactCard', CATEGORY, MOCK_FILE);

    expect(result.is_tc_candidate).toBe(false);
  });

  test.skip('Invoice → not TC (copyWith() takes an extra parameter, not a no-arg clone() contract)', async () => {
    const result = await analyseConstruct('Invoice', CATEGORY, MOCK_FILE);

    expect(result.is_tc_candidate).toBe(false);
  });

  test.skip('Point → not TC (private copy constructor only, no clone() contract, nothing implements/extends it)', async () => {
    const result = await analyseConstruct('Point', CATEGORY, MOCK_FILE);

    expect(result.is_tc_candidate).toBe(false);
  });
});
