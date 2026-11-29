import * as fs from 'fs';
import * as path from 'path';

import {
  EMPTY_QUOTA,
  parseQuotaState,
  serializeQuotaState,
  type QuotaRead,
  type QuotaState,
  type QuotaStore,
} from '@/background/live/quotaStore';
import type { Clock } from '@/background/scheduler/clock';

/** A lock older than this was left by a window that died mid-update, and is broken. */
export const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 20;
/** How long `transact` waits for another window's lock before failing closed. */
export const DEFAULT_LOCK_WAIT_MS = 2_000;

export interface FileQuotaStoreOptions {
  /** The JSON file; its directory is created if missing. */
  readonly file: string;
  readonly clock: Clock;
  readonly lockWaitMs?: number;
}

function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/**
 * Card 15: the shared quota record as one JSON file in the extension's global storage, which
 * every window of this user on this machine sees. Updates hold an exclusive lock file (created
 * with `wx`, which the OS makes atomic), and write a temporary file that is renamed over the
 * record, so a reader never sees half a write. Any failure is reported, never thrown, and an
 * unreadable file is never taken as empty. Node built-ins only; time comes from the `Clock`.
 */
export class FileQuotaStore implements QuotaStore {
  private readonly file: string;
  private readonly lock: string;
  private readonly clock: Clock;
  private readonly lockWaitMs: number;
  private writes = 0;

  constructor(options: FileQuotaStoreOptions) {
    this.file = options.file;
    this.lock = `${options.file}.lock`;
    this.clock = options.clock;
    this.lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
  }

  read(): QuotaRead {
    let text: string;
    try {
      text = fs.readFileSync(this.file, 'utf8');
    } catch (error) {
      return codeOf(error) === 'ENOENT'
        ? { ok: true, state: EMPTY_QUOTA }
        : { ok: false, reason: 'usage record unreadable' };
    }
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      return { ok: false, reason: 'usage record unreadable' };
    }
    const state = parseQuotaState(value);
    return state === undefined
      ? { ok: false, reason: 'usage record unreadable' }
      : { ok: true, state };
  }

  async transact(
    update: (state: QuotaState) => QuotaState | undefined,
  ): Promise<QuotaRead> {
    const handle = await this.acquire();
    if (handle === undefined) {
      return { ok: false, reason: 'usage record locked' };
    }
    try {
      const read = this.read();
      if (!read.ok) {
        return read;
      }
      let next: QuotaState | undefined;
      try {
        next = update(read.state);
      } catch {
        return { ok: false, reason: 'usage record update failed' };
      }
      if (next === undefined) {
        return read;
      }
      return this.write(next)
        ? { ok: true, state: next }
        : { ok: false, reason: 'usage record not saved' };
    } finally {
      this.release(handle);
    }
  }

  private async acquire(): Promise<number | undefined> {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
    } catch {
      return undefined;
    }
    const deadline = this.clock.now() + this.lockWaitMs;
    for (;;) {
      try {
        const fd = fs.openSync(this.lock, 'wx');
        fs.writeSync(fd, `${process.pid} ${this.clock.now()}`);
        return fd;
      } catch (error) {
        if (codeOf(error) !== 'EEXIST') {
          return undefined;
        }
      }
      this.breakIfStale();
      if (this.clock.now() >= deadline) {
        return undefined;
      }
      await new Promise<void>((resolve) =>
        this.clock.setTimeout(resolve, LOCK_RETRY_MS),
      );
    }
  }

  private breakIfStale(): void {
    try {
      // The composition root binds the real clock, on the file system's time base.
      const age = this.clock.now() - fs.statSync(this.lock).mtimeMs;
      // A lock from the future (a clock change) is as suspect as a very old one.
      if (age > LOCK_STALE_MS || age < -LOCK_STALE_MS) {
        fs.unlinkSync(this.lock);
      }
    } catch {
      // Gone already, or unreadable: the next attempt decides.
    }
  }

  private release(fd: number): void {
    try {
      fs.closeSync(fd);
    } catch {
      // Closing can only fail if it is already closed.
    }
    try {
      fs.unlinkSync(this.lock);
    } catch {
      // Broken as stale by another window; nothing more to do.
    }
  }

  private write(state: QuotaState): boolean {
    const temp = `${this.file}.${process.pid}.${++this.writes}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(serializeQuotaState(state)));
      fs.renameSync(temp, this.file);
      return true;
    } catch {
      try {
        fs.unlinkSync(temp);
      } catch {
        // Never written, or already moved.
      }
      return false;
    }
  }
}
