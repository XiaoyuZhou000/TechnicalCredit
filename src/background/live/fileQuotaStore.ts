import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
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

/**
 * A lock whose owner can't be read (its writer died between creating and filling it) is broken
 * only once it is this old. A live owner fills its lock straight after creating it.
 */
export const UNREADABLE_LOCK_MS = 60_000;
const LOCK_RETRY_MS = 20;
/** How long `transact` waits for another window's lock before failing closed. */
export const DEFAULT_LOCK_WAIT_MS = 2_000;

export interface FileQuotaStoreOptions {
  /** The JSON file; its directory is created if missing. */
  readonly file: string;
  readonly clock: Clock;
  readonly lockWaitMs?: number;
  /** Whether a process on this host is still running; replaceable in tests. */
  readonly isAlive?: (pid: number) => boolean;
  /** This machine's name, as written into locks; replaceable in tests. */
  readonly host?: string;
}

interface LockOwner {
  readonly host: string;
  readonly pid: number;
  readonly token: string;
}

function codeOf(error: unknown): string | undefined {
  return typeof error === 'object' && error !== null && 'code' in error
    ? String((error as { code: unknown }).code)
    : undefined;
}

/** `process.kill(pid, 0)` sends nothing: it only asks whether the process exists. */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists, but belongs to someone else. Only ESRCH means it is gone.
    return codeOf(error) !== 'ESRCH';
  }
}

function parseOwner(text: string): LockOwner | undefined {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== 'object' || value === null) {
      return undefined;
    }
    const v = value as Record<string, unknown>;
    return typeof v.host === 'string' &&
      typeof v.pid === 'number' &&
      Number.isInteger(v.pid) &&
      typeof v.token === 'string'
      ? { host: v.host, pid: v.pid, token: v.token }
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Card 15: the shared quota record as one JSON file in the extension's global storage, which
 * every window of this user on this machine sees. See ARCHITECTURE.md, "Live usage controls
 * (card 15)".
 *
 * - Updates hold an exclusive lock file, created with `wx` (atomic in the OS), naming its owner:
 *   host, process id and a random token.
 * - Ownership is checked against the token before the record is written and before the lock is
 *   removed, so a window that lost its lock never overwrites a newer record or removes another
 *   window's lock.
 * - Another window's lock is broken only when its owner is provably gone: a process on this host
 *   that no longer runs, or (for a lock whose owner can't be read) one older than
 *   `UNREADABLE_LOCK_MS`. A live owner's lock is never broken, however old, so a slow window
 *   makes the others fail closed rather than race it. Clock changes don't matter.
 * - The record is written to a temporary file and renamed over, so a reader never sees half a
 *   write. Any failure is reported, never thrown, and an unreadable record is never taken as
 *   empty. Node built-ins only; time comes from the `Clock`.
 */
export class FileQuotaStore implements QuotaStore {
  private readonly file: string;
  private readonly lock: string;
  private readonly clock: Clock;
  private readonly lockWaitMs: number;
  private readonly isAlive: (pid: number) => boolean;
  private readonly host: string;
  private writes = 0;

  constructor(options: FileQuotaStoreOptions) {
    this.file = options.file;
    this.lock = `${options.file}.lock`;
    this.clock = options.clock;
    this.lockWaitMs = options.lockWaitMs ?? DEFAULT_LOCK_WAIT_MS;
    this.isAlive = options.isAlive ?? processAlive;
    this.host = options.host ?? os.hostname();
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
    const token = await this.acquire();
    if (token === undefined) {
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
      if (!this.owns(token)) {
        return { ok: false, reason: 'usage record lock lost' };
      }
      return this.write(next)
        ? { ok: true, state: next }
        : { ok: false, reason: 'usage record not saved' };
    } finally {
      this.release(token);
    }
  }

  private async acquire(): Promise<string | undefined> {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
    } catch {
      return undefined;
    }
    const deadline = this.clock.now() + this.lockWaitMs;
    for (;;) {
      const token = this.tryCreate();
      if (token !== false) {
        return token;
      }
      this.breakIfOwnerGone();
      if (this.clock.now() >= deadline) {
        return undefined;
      }
      await new Promise<void>((resolve) =>
        this.clock.setTimeout(resolve, LOCK_RETRY_MS),
      );
    }
  }

  /** The new lock's token; `false` if another window holds it; `undefined` on any other error. */
  private tryCreate(): string | false | undefined {
    const owner: LockOwner = {
      host: this.host,
      pid: process.pid,
      token: randomUUID(),
    };
    let fd: number;
    try {
      fd = fs.openSync(this.lock, 'wx');
    } catch (error) {
      return codeOf(error) === 'EEXIST' ? false : undefined;
    }
    let written = false;
    try {
      fs.writeSync(fd, JSON.stringify(owner));
      written = true;
    } catch {
      // Handled below, once the descriptor is closed.
    }
    try {
      fs.closeSync(fd);
    } catch {
      // Already closed.
    }
    if (written) {
      return owner.token;
    }
    // This attempt created the lock but couldn't name its owner: remove it, so an empty lock
    // doesn't block every window until unreadable-lock recovery.
    try {
      fs.unlinkSync(this.lock);
    } catch {
      // Already gone.
    }
    return undefined;
  }

  private readOwner(): { owner?: LockOwner; mtimeMs: number } | undefined {
    try {
      const text = fs.readFileSync(this.lock, 'utf8');
      const { mtimeMs } = fs.statSync(this.lock);
      return { owner: parseOwner(text), mtimeMs };
    } catch {
      return undefined;
    }
  }

  private owns(token: string): boolean {
    return this.readOwner()?.owner?.token === token;
  }

  private breakIfOwnerGone(): void {
    const seen = this.readOwner();
    if (seen === undefined) {
      return;
    }
    const { owner, mtimeMs } = seen;
    let gone: boolean;
    if (owner === undefined) {
      // The composition root binds the real clock, on the file system's time base. A lock dated
      // in the future (a clock change) is never old enough.
      gone = this.clock.now() - mtimeMs > UNREADABLE_LOCK_MS;
    } else {
      // On another host its process can't be checked: ownership is uncertain, so keep waiting.
      gone = owner.host === this.host && !this.isAlive(owner.pid);
    }
    if (!gone) {
      return;
    }
    // Only the lock just judged gone is removed: if it was replaced meanwhile, keep the new one.
    const again = this.readOwner();
    if (again?.owner?.token === owner?.token && again?.mtimeMs === mtimeMs) {
      try {
        fs.unlinkSync(this.lock);
      } catch {
        // Removed by another window already.
      }
    }
  }

  private release(token: string): void {
    if (!this.owns(token)) {
      return;
    }
    try {
      fs.unlinkSync(this.lock);
    } catch {
      // Already gone.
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
