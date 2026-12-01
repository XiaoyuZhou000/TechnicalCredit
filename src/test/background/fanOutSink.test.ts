import { fanOutSink } from '@/background/events/fanOutSink';
import type {
  FileClosedNotice,
  FileSnapshot,
  SnapshotSink,
} from '@/background/events/fileEvents';

/** Card 19: one monitor sink feeding the scheduler and the index, each isolated. */

const snap: FileSnapshot = {
  workspaceId: 'file:///w',
  fileUri: 'file:///w/A.java',
  languageId: 'java',
  version: 1,
  content: 'class A {}',
  trigger: 'edit',
  observedAt: 0,
};
const close: FileClosedNotice = {
  workspaceId: 'file:///w',
  fileUri: 'file:///w/A.java',
  observedAt: 0,
};

function recorder(name: string, calls: string[], throws = false): SnapshotSink {
  return {
    submit: () => {
      calls.push(`${name}.submit`);
      if (throws) {
        throw new Error(`${name} failed`);
      }
    },
    closed: () => {
      calls.push(`${name}.closed`);
      if (throws) {
        throw new Error(`${name} failed`);
      }
    },
  };
}

describe('fanOutSink', () => {
  it('forwards every event to each target, in order', () => {
    const calls: string[] = [];
    const sink = fanOutSink(
      [recorder('scheduler', calls), recorder('index', calls)],
      () => undefined,
    );
    sink.submit(snap);
    sink.closed(close);
    expect(calls).toEqual([
      'scheduler.submit',
      'index.submit',
      'scheduler.closed',
      'index.closed',
    ]);
  });

  it('still delivers to the next target when one throws, and reports the error', () => {
    const calls: string[] = [];
    const errors: unknown[] = [];
    const sink = fanOutSink(
      [recorder('first', calls, true), recorder('second', calls)],
      (error) => errors.push(error),
    );
    sink.submit(snap);
    expect(calls).toEqual(['first.submit', 'second.submit']);
    expect(errors).toHaveLength(1);
  });

  it('leaves the first target unaffected when the second throws', () => {
    const calls: string[] = [];
    const errors: unknown[] = [];
    const sink = fanOutSink(
      [recorder('scheduler', calls), recorder('index', calls, true)],
      (error) => errors.push(error),
    );
    sink.closed(close);
    sink.submit(snap);
    expect(calls).toEqual([
      'scheduler.closed',
      'index.closed',
      'scheduler.submit',
      'index.submit',
    ]);
    expect(errors).toHaveLength(2);
  });
});
