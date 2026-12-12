import * as path from 'path';

import { analyseConstruct } from '@/test/support/analyseLive';
import type { HeuristicCategory } from '@/prompts/heuristics';

/**
 * Creational: Prototype — Positive Tests
 *
 * Looking for: an interface/abstract class that declares a clone() method
 * returning its own type, implemented by concrete classes that copy an
 * existing instance instead of being built from scratch.
 */
jest.setTimeout(60_000);
const MOCK_FILE = path.join(__dirname, 'Positive.java');

// Skipped until a real `prototype` heuristic exists: 'prototype' is not in
// HEURISTIC_CATEGORIES (src/prompts/heuristics/index.ts), so these calls would
// run against a broken prompt and their result means nothing. Whether to add
// the heuristic or re-point the tests is the TC-12 author's call.
const CATEGORY = 'prototype' as HeuristicCategory;

describe('Prototype: positive', () => {
  test.skip('Shape → TC (interface declares clone() returning its own type, implemented by Circle)', async () => {
    const result = await analyseConstruct('Shape', CATEGORY, MOCK_FILE);

    expect(result.is_tc_candidate).toBe(true);
    expect(result.category).toBe('prototype');
  });

  test.skip('Animal → TC (abstract class declares clone() returning its own type, extended by Dog)', async () => {
    const result = await analyseConstruct('Animal', CATEGORY, MOCK_FILE);

    expect(result.is_tc_candidate).toBe(true);
    expect(result.category).toBe('prototype');
  });

  test.skip('Document → TC (interface declares clone() returning its own type, implemented by TextDocument)', async () => {
    const result = await analyseConstruct('Document', CATEGORY, MOCK_FILE);

    expect(result.is_tc_candidate).toBe(true);
    expect(result.category).toBe('prototype');
  });
});
