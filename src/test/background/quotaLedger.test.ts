import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  FileQuotaStore,
  UNREADABLE_LOCK_MS,
} from '@/background/live/fileQuotaStore';
import {
  QuotaLedger,
  RESERVATION_TTL_MS,
  USAGE_WINDOW_MS,
  type QuotaLedgerOptions,
} from '@/background/live/quotaLedger';
import {
  MemoryQuotaStore,
  type QuotaStore,
} from '@/background/live/quotaStore';
import type { Clock } from '@/background/scheduler/clock';
import { createFakeTimers } from '@/test/background/fakeTimers';

/** The `fs` module object itself, which the store reads its functions from at call time. */
const realFs = jest.requireActual<typeof fs>('fs');

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 15 (ARCHITECTURE.md, "Live usage controls (card 15)"): paid analysis attempts and
 * requests per rolling 24 h, shared by every window, admitted atomically, failing closed.
 */

const RESERVE = 48;

function ledgerOn(
  store: QuotaStore,
  windowId = 'a',
  clock: Clock = createFakeTimers(),
  extra: Partial<QuotaLedgerOptions> = {},
): QuotaLedger {
  return new QuotaLedger({
    store,
    windowId,
    clock,
    reservePerAnalysis: RESERVE,
    ...extra,
  });
}

/** Runs one admitted analysis that sends `requests` requests, then releases it. */
async function analysis(
  ledger: QuotaLedger,
  requests: number,
): Promise<boolean> {
  const admitted = await ledger.admit();
  if (!admitted.ok) {
    return false;
  }
  for (let i = 0; i < requests; i++) {
    await admitted.handle.record();
  }
  await admitted.handle.release();
  return true;
}

describe('QuotaLedger: attempts, not requests', () => {
  it('counts an attempt once, on its first request, and every request', async () => {
    const ledger = ledgerOn(new MemoryQuotaStore());
    await analysis(ledger, 8);
    ledger.invalidate();
    expect(ledger.view()).toMatchObject({
      attemptsUsed: 1,
      requestsUsed: 8,
      attemptsReserved: 0,
      requestsReserved: 0,
    });
    expect(ledger.view().attemptLimit).toBe(400);
    expect(ledger.view().requestLimit).toBe(3_200);
  });

  it('charges nothing for an analysis that sent no request', async () => {
    const ledger = ledgerOn(new MemoryQuotaStore());
    await analysis(ledger, 0);
    ledger.invalidate();
    expect(ledger.view()).toMatchObject({ attemptsUsed: 0, requestsUsed: 0 });
  });

  it('holds one attempt and 48 requests while admitted, and gives back the unused ones', async () => {
    const ledger = ledgerOn(new MemoryQuotaStore());
    const admitted = await ledger.admit();
    if (!admitted.ok) {
      throw new Error('not admitted');
    }
    expect(ledger.view()).toMatchObject({
      attemptsReserved: 1,
      requestsReserved: 48,
    });
    await admitted.handle.record();
    expect(ledger.view()).toMatchObject({
      attemptsUsed: 1,
      attemptsReserved: 0,
      requestsUsed: 1,
      requestsReserved: 47,
    });
    await admitted.handle.release();
    expect(ledger.view()).toMatchObject({
      attemptsReserved: 0,
      requestsReserved: 0,
    });
  });

  it('admits the 400th attempt and refuses the 401st', async () => {
    const ledger = ledgerOn(new MemoryQuotaStore(), 'a', createFakeTimers(), {
      attemptLimit: 3,
    });
    expect(await analysis(ledger, 1)).toBe(true);
    expect(await analysis(ledger, 1)).toBe(true);
    expect(await analysis(ledger, 1)).toBe(true);
    const refused = await ledger.admit();
    expect(refused).toEqual({ ok: false, reason: 'limit' });
    expect(ledger.view().admits).toBe(false);
  });

  it('enforces the request ceiling separately, reserving the worst case up front', async () => {
    // 100 requests allowed: two analyses fit (2 × 48 = 96), a third would not.
    const ledger = ledgerOn(new MemoryQuotaStore(), 'a', createFakeTimers(), {
      requestLimit: 100,
    });
    const first = await ledger.admit();
    const second = await ledger.admit();
    expect(first.ok && second.ok).toBe(true);
    expect(await ledger.admit()).toEqual({ ok: false, reason: 'limit' });
  });

  it('says when the limit resets, from the attempts that must age out', async () => {
    const clock = createFakeTimers();
    const ledger = ledgerOn(new MemoryQuotaStore(), 'a', clock, {
      attemptLimit: 2,
    });
    await analysis(ledger, 1);
    clock.advance(1_000);
    await analysis(ledger, 1);
    expect(ledger.view().resetsAt).toBe(USAGE_WINDOW_MS);
    clock.advance(USAGE_WINDOW_MS - 1_000);
    ledger.invalidate();
    expect(ledger.view().admits).toBe(true);
  });

  it('drops entries at 24 h: counted just before, gone at 24 h', async () => {
    const clock = createFakeTimers();
    const ledger = ledgerOn(new MemoryQuotaStore(), 'a', clock);
    await analysis(ledger, 1);
    clock.advance(USAGE_WINDOW_MS - 1);
    ledger.invalidate();
    expect(ledger.view().attemptsUsed).toBe(1);
    clock.advance(1);
    ledger.invalidate();
    expect(ledger.view().attemptsUsed).toBe(0);
  });

  it('forgets a reservation abandoned by a window that died', async () => {
    const clock = createFakeTimers();
    const store = new MemoryQuotaStore();
    const dead = ledgerOn(store, 'dead', clock, { attemptLimit: 1 });
    expect((await dead.admit()).ok).toBe(true);
    const alive = ledgerOn(store, 'alive', clock, { attemptLimit: 1 });
    expect((await alive.admit()).ok).toBe(false);
    clock.advance(RESERVATION_TTL_MS);
    expect((await alive.admit()).ok).toBe(true);
  });
});

describe('QuotaLedger: only a live reservation may record', () => {
  async function admitted(ledger: QuotaLedger) {
    const outcome = await ledger.admit();
    if (!outcome.ok) {
      throw new Error('not admitted');
    }
    return outcome.handle;
  }

  it('refuses a request from a session resuming after its lease expired, recording nothing', async () => {
    const clock = createFakeTimers();
    const store = new MemoryQuotaStore();
    const old = ledgerOn(store, 'old', clock, { attemptLimit: 1 });
    const handle = await admitted(old);

    clock.advance(RESERVATION_TTL_MS);
    // The freed slot is taken by another window meanwhile.
    const other = ledgerOn(store, 'other', clock, { attemptLimit: 1 });
    const theirs = await admitted(other);
    await theirs.record();

    expect(await handle.record()).toBe('expired');
    other.invalidate();
    expect(other.view()).toMatchObject({ attemptsUsed: 1, requestsUsed: 1 });
  });

  it('refuses a request after release', async () => {
    const ledger = ledgerOn(new MemoryQuotaStore());
    const handle = await admitted(ledger);
    await handle.release();
    expect(await handle.record()).toBe('expired');
    ledger.invalidate();
    expect(ledger.view()).toMatchObject({ attemptsUsed: 0, requestsUsed: 0 });
  });

  it('refuses a request beyond the reserved allowance', async () => {
    const ledger = ledgerOn(new MemoryQuotaStore(), 'a', createFakeTimers(), {
      reservePerAnalysis: 2,
    });
    const handle = await admitted(ledger);
    expect(await handle.record()).toBe('recorded');
    expect(await handle.record()).toBe('recorded');
    expect(await handle.record()).toBe('expired');
    ledger.invalidate();
    expect(ledger.view().requestsUsed).toBe(2);
  });

  it('renews the lease with every recorded request', async () => {
    const clock = createFakeTimers();
    const ledger = ledgerOn(new MemoryQuotaStore(), 'a', clock);
    const handle = await admitted(ledger);
    clock.advance(RESERVATION_TTL_MS - 1);
    expect(await handle.record()).toBe('recorded');
    clock.advance(RESERVATION_TTL_MS - 1);
    expect(await handle.record()).toBe('recorded');
  });
});

describe('QuotaLedger: fails closed', () => {
  it('treats an unreadable record as unavailable, never as empty', async () => {
    const store = new MemoryQuotaStore();
    store.rawSet({ format: 9, attempts: 'x' });
    const ledger = ledgerOn(store);
    expect(ledger.view()).toMatchObject({
      reliable: false,
      admits: false,
      reason: 'usage record unreadable',
    });
    expect(await ledger.admit()).toEqual({ ok: false, reason: 'unavailable' });
  });

  it('reports a request it could not record, so the caller stops', async () => {
    const store = new MemoryQuotaStore();
    const ledger = ledgerOn(store);
    const admitted = await ledger.admit();
    if (!admitted.ok) {
      throw new Error('not admitted');
    }
    store.failWrites = true;
    expect(await admitted.handle.record()).toBe('unavailable');
    expect(ledger.view().reliable).toBe(false);
  });

  it('is reliable again once a probe can read, lock and save', async () => {
    const store = new MemoryQuotaStore();
    store.failWrites = true;
    const ledger = ledgerOn(store);
    expect(await ledger.probe()).toBe(false);
    store.failWrites = false;
    expect(await ledger.probe()).toBe(true);
    expect(ledger.view().reliable).toBe(true);
  });
});

describe('QuotaLedger: clock set back', () => {
  /** A clock the test can set backwards, as the wall clock can be. */
  function movableClock(start: number) {
    let now = start;
    const clock: Clock = {
      now: () => now,
      setTimeout: () => 0,
      clearTimeout: () => undefined,
    };
    return { clock, set: (t: number) => (now = t) };
  }

  it('reads again when the clock moves back in the same window, instead of keeping an old view', async () => {
    const { clock, set } = movableClock(10 * USAGE_WINDOW_MS);
    const ledger = ledgerOn(new MemoryQuotaStore(), 'a', clock, {
      attemptLimit: 1,
    });
    await analysis(ledger, 1);
    expect(ledger.view()).toMatchObject({ attemptsUsed: 1, admits: false });

    // Three days back, with no new ledger: the future-dated attempt is rebased and saved.
    set(7 * USAGE_WINDOW_MS);
    expect(ledger.view().attemptsUsed).toBe(1);
    await new Promise((resolve) => setImmediate(resolve));

    // A day later by the new clock, the rebased attempt has aged out.
    set(8 * USAGE_WINDOW_MS);
    expect(ledger.view()).toMatchObject({ attemptsUsed: 0, admits: true });
  });

  it('rebases future-dated entries to now and saves them, so they age out a day later', async () => {
    const clock = createFakeTimers();
    clock.advance(10 * USAGE_WINDOW_MS);
    const store = new MemoryQuotaStore();
    const before = ledgerOn(store, 'a', clock, { attemptLimit: 1 });
    await analysis(before, 1);

    // The wall clock jumps back three days, and the window restarts.
    const rolledBack = createFakeTimers();
    rolledBack.advance(7 * USAGE_WINDOW_MS);
    const after = ledgerOn(store, 'a', rolledBack, { attemptLimit: 1 });
    expect(after.view()).toMatchObject({ attemptsUsed: 1, admits: false });
    await Promise.resolve();
    await new Promise((resolve) => setImmediate(resolve));

    rolledBack.advance(USAGE_WINDOW_MS);
    after.invalidate();
    expect(after.view()).toMatchObject({ attemptsUsed: 0, admits: true });
  });
});

/** The real clock for file tests: lock waits and staleness use file-system time. */
const realClock: Clock = {
  now: () => Date.now(),
  setTimeout: (callback, ms) => setTimeout(callback, ms),
  clearTimeout: (handle) =>
    clearTimeout(handle as Parameters<typeof clearTimeout>[0]),
};

describe('FileQuotaStore: shared across windows', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tc-quota-'));
    file = path.join(dir, 'nested', 'live-quota.json');
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fileLedger = (windowId: string, attemptLimit = 400) =>
    ledgerOn(
      new FileQuotaStore({ file, clock: realClock }),
      windowId,
      realClock,
      { attemptLimit },
    );

  it('starts empty when no record exists, and creates it on first write', async () => {
    const ledger = fileLedger('a');
    expect(ledger.view()).toMatchObject({ reliable: true, attemptsUsed: 0 });
    await analysis(ledger, 2);
    expect(fs.existsSync(file)).toBe(true);
    expect(fileLedger('b').view()).toMatchObject({
      attemptsUsed: 1,
      requestsUsed: 2,
    });
  });

  it('lets exactly one of two windows take the final slot', async () => {
    const setup = fileLedger('setup', 2);
    await analysis(setup, 1);
    const [a, b] = [fileLedger('a', 2), fileLedger('b', 2)];

    const results = await Promise.all([a.admit(), b.admit()]);

    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok)).toEqual([
      { ok: false, reason: 'limit' },
    ]);
  });

  it("never loses a window's requests when two record at once", async () => {
    const [a, b] = [fileLedger('a'), fileLedger('b')];
    await Promise.all([analysis(a, 8), analysis(b, 8)]);
    expect(fileLedger('c').view()).toMatchObject({
      attemptsUsed: 2,
      requestsUsed: 16,
    });
  });

  it('fails closed on a corrupt record, and never overwrites it', async () => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ not json');
    const ledger = fileLedger('a');
    expect(ledger.view()).toMatchObject({ reliable: false, admits: false });
    expect(await ledger.admit()).toEqual({ ok: false, reason: 'unavailable' });
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json');
  });

  const HOST = 'this-host';

  /** Plants a lock as another window would hold it, dated `ageMs` ago (negative: the future). */
  function plantLock(owner: unknown, ageMs = 0): string {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const lock = `${file}.lock`;
    fs.writeFileSync(
      lock,
      typeof owner === 'string' ? owner : JSON.stringify(owner),
    );
    const at = (Date.now() - ageMs) / 1000;
    fs.utimesSync(lock, at, at);
    return lock;
  }

  function lockStore(isAlive: (pid: number) => boolean): FileQuotaStore {
    return new FileQuotaStore({
      file,
      clock: realClock,
      lockWaitMs: 80,
      host: HOST,
      isAlive,
    });
  }

  it("never breaks a live owner's lock, however old: it fails closed instead", async () => {
    const lock = plantLock(
      { host: HOST, pid: 4242, token: 'theirs' },
      10 * 60_000,
    );
    const read = await lockStore(() => true).transact((state) => state);
    expect(read).toEqual({ ok: false, reason: 'usage record locked' });
    expect(JSON.parse(fs.readFileSync(lock, 'utf8'))).toMatchObject({
      token: 'theirs',
    });
  });

  it("never breaks a live owner's lock dated in the future by a clock change", async () => {
    const lock = plantLock(
      { host: HOST, pid: 4242, token: 'theirs' },
      -24 * 60 * 60_000,
    );
    expect((await lockStore(() => true).transact((state) => state)).ok).toBe(
      false,
    );
    expect(fs.existsSync(lock)).toBe(true);
  });

  it('never breaks a lock held on another host, whose process it cannot check', async () => {
    const lock = plantLock(
      { host: 'other-host', pid: 4242, token: 'theirs' },
      10 * 60_000,
    );
    expect((await lockStore(() => false).transact((state) => state)).ok).toBe(
      false,
    );
    expect(fs.existsSync(lock)).toBe(true);
  });

  it('breaks a lock whose owner process has died, at any age or date', async () => {
    plantLock({ host: HOST, pid: 4242, token: 'dead' }, -60_000);
    const store = lockStore((pid) => pid !== 4242);
    const read = await store.transact((state) => ({ ...state, attempts: [1] }));
    expect(read.ok).toBe(true);
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
  });

  it('breaks an unreadable lock only once it is older than its writer could still be filling it', async () => {
    plantLock('half-written', 1_000);
    expect((await lockStore(() => true).transact((state) => state)).ok).toBe(
      false,
    );
    plantLock('half-written', UNREADABLE_LOCK_MS + 1_000);
    expect((await lockStore(() => true).transact((state) => state)).ok).toBe(
      true,
    );
  });

  it('does not write, or remove the lock, once its own lock was replaced', async () => {
    const store = lockStore(() => true);
    await store.transact((state) => ({ ...state, attempts: [1] }));
    const before = fs.readFileSync(file, 'utf8');

    const read = await store.transact((state) => {
      // Another window takes over the lock while this update is being prepared.
      fs.writeFileSync(
        `${file}.lock`,
        JSON.stringify({ host: HOST, pid: 4242, token: 'theirs' }),
      );
      return { ...state, attempts: [1, 2] };
    });

    expect(read).toEqual({ ok: false, reason: 'usage record lock lost' });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
    expect(JSON.parse(fs.readFileSync(`${file}.lock`, 'utf8'))).toMatchObject({
      token: 'theirs',
    });
  });

  it('removes the lock it created when writing its owner fails, so no window is blocked', async () => {
    const store = lockStore(() => true);
    const writeSync = jest
      .spyOn(realFs, 'writeSync')
      .mockImplementationOnce(() => {
        throw new Error('disk full');
      });

    const failed = await store.transact((state) => state);
    writeSync.mockRestore();

    expect(failed).toEqual({ ok: false, reason: 'usage record locked' });
    expect(fs.existsSync(`${file}.lock`)).toBe(false);
    const next = await store.transact((state) => ({ ...state, attempts: [1] }));
    expect(next.ok).toBe(true);
  });

  it('keeps counting across a restart', async () => {
    await analysis(fileLedger('a'), 3);
    expect(fileLedger('a').view()).toMatchObject({
      attemptsUsed: 1,
      requestsUsed: 3,
    });
  });
});
