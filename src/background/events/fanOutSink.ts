import type {
  FileClosedNotice,
  FileSnapshot,
  SnapshotSink,
} from '@/background/events/fileEvents';

/**
 * Card 19: the monitor's single sink, forwarding every snapshot and close to each target in
 * order. Each target is isolated, so a consumer that throws (the workspace index, say) can never
 * stop the scheduler from receiving the event. Vscode-free.
 */
export function fanOutSink(
  targets: readonly SnapshotSink[],
  onError: (error: unknown) => void,
): SnapshotSink {
  const each = (send: (target: SnapshotSink) => void): void => {
    for (const target of targets) {
      try {
        send(target);
      } catch (error: unknown) {
        onError(error);
      }
    }
  };
  return {
    submit: (snapshot: FileSnapshot) =>
      each((target) => target.submit(snapshot)),
    closed: (notice: FileClosedNotice) =>
      each((target) => target.closed(notice)),
  };
}
