import { createHash } from 'crypto';

import {
  DEFAULT_CONTEXT_LIMITS,
  type ContextLimits,
} from '@/context/dependencyContext/limits';
import type { DependencyContext } from '@/context/dependencyContext/types';
import { createDependencySection } from '@/prompts/userPrompts';

/**
 * Bump when the dependency context changes in a way the rendered sample can't show: the
 * selection rules, the summary walk in `javaParser/summary.ts`, truncation, or the order
 * summaries are taken in. Limit and wording changes need no bump: they change the version on
 * their own (clarification Q4).
 */
export const CONTEXT_LOGIC_REVISION = 1;

/** A fixed context, rendered so a change to the prompt section's text changes the version. */
const SAMPLE: DependencyContext = Object.freeze({
  summaries: Object.freeze([
    Object.freeze({
      uri: 'file:///sample/domain/Order.java',
      contentHash: '0'.repeat(64),
      path: 'domain/Order.java',
      lines: Object.freeze([
        'package domain;',
        '@Deprecated public class Order',
        '  public int lineCount();',
      ]),
      droppedMembers: 0,
    }),
    Object.freeze({
      uri: 'file:///sample/domain/OrderRepository.java',
      contentHash: '1'.repeat(64),
      path: 'domain/OrderRepository.java',
      lines: Object.freeze([
        'package domain;',
        'public interface OrderRepository',
        '  // … 2 more members omitted',
      ]),
      droppedMembers: 2,
    }),
  ]),
  omitted: Object.freeze({ external: 1 }),
  partial: true,
  chars: 0,
  changed: 0,
  unreadable: 0,
  read: Object.freeze([]),
});

export interface ContextVersionInputs {
  readonly revision: number;
  readonly limits: ContextLimits;
  readonly sample: DependencyContext;
}

/** `ctx-` and the first 16 hex characters of a SHA-256 over the inputs. */
export function contextVersionOf(inputs: ContextVersionInputs): string {
  const canonical = JSON.stringify([
    inputs.revision,
    [
      inputs.limits.maxFiles,
      inputs.limits.maxSummaryChars,
      inputs.limits.maxTotalChars,
    ],
    createDependencySection(inputs.sample),
  ]);
  const hash = createHash('sha256').update(canonical, 'utf8').digest('hex');
  return `ctx-${hash.slice(0, 16)}`;
}

/**
 * Card 21 (constitution III): part of every context fingerprint, so a change to how context is
 * built or shown invalidates context results only. It never touches the detector version, so
 * single-file results keep their hits. Pinned by a snapshot test.
 */
export const CONTEXT_VERSION = contextVersionOf({
  revision: CONTEXT_LOGIC_REVISION,
  limits: DEFAULT_CONTEXT_LIMITS,
  sample: SAMPLE,
});

export const CONTEXT_VERSION_SAMPLE = SAMPLE;
