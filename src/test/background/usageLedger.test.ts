import type { CacheStore } from '@/background/cache/resultCache';
import {
  LEDGER_KEY_PREFIX,
  USAGE_WINDOW_MS,
  UsageLedger,
} from '@/background/live/usageLedger';
import { createFakeTimers } from '@/test/background/fakeTimers';
import {
  createMemoryCacheStore,
  rejectingUpdateStore,
  throwingGetStore,
} from '@/test/background/memoryCacheStore';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/** Card 15 (data-model.md UsageLedger): requests in the last 24 h, shared by every window. */

function ledgerOn(
  store: CacheStore,
  windowId: string,
  timers = createFakeTimers(),
) {
  return new UsageLedger({ store, windowId, clock: timers, limit: 400 });
}

describe('UsageLedger', () => {
  it('writes only its own window key, holding timestamps only', () => {
    const store = createMemoryCacheStore();
    const timers = createFakeTimers();
    timers.advance(1_000);
    const ledger = ledgerOn(store, 'window-a', timers);

    ledger.record();
    ledger.record();

    expect(store.keys()).toEqual([`${LEDGER_KEY_PREFIX}window-a`]);
    expect(store.get(`${LEDGER_KEY_PREFIX}window-a`)).toEqual({
      format: 1,
      sentAt: [1_000, 1_000],
    });
    expect(ledger.used()).toBe(2);
    expect(ledger.limit).toBe(400);
  });

  it('drops entries once they are 24 h old: counted just before, gone at 24 h', () => {
    const timers = createFakeTimers();
    const ledger = ledgerOn(createMemoryCacheStore(), 'w', timers);
    ledger.record();

    timers.advance(USAGE_WINDOW_MS - 1);
    expect(ledger.used()).toBe(1);

    timers.advance(1);
    expect(ledger.used()).toBe(0);
  });

  it('sums every window on the machine, and no window overwrites another', () => {
    const store = createMemoryCacheStore();
    const timers = createFakeTimers();
    const a = ledgerOn(store, 'a', timers);
    const b = ledgerOn(store, 'b', timers);

    a.record();
    b.record();
    b.record();
    a.record();

    expect(a.used()).toBe(4);
    expect(b.used()).toBe(4);
    expect(
      (store.get(`${LEDGER_KEY_PREFIX}a`) as { sentAt: number[] }).sentAt,
    ).toHaveLength(2);
  });

  it('keeps counting its own earlier requests after a restart', () => {
    const store = createMemoryCacheStore();
    const timers = createFakeTimers();
    ledgerOn(store, 'same', timers).record();

    expect(ledgerOn(store, 'same', timers).used()).toBe(1);
  });

  it('tells when enough entries will have aged out', () => {
    const timers = createFakeTimers();
    const ledger = ledgerOn(createMemoryCacheStore(), 'w', timers);
    ledger.record();
    timers.advance(5_000);
    ledger.record();

    expect(ledger.freeAt(1)).toBe(USAGE_WINDOW_MS);
    expect(ledger.freeAt(2)).toBe(5_000 + USAGE_WINDOW_MS);
    expect(ledger.freeAt(3)).toBeUndefined();
    expect(ledger.freeAt(0)).toBe(timers.now());
  });

  it('counts a corrupt or foreign value as empty, and replaces its own on the next write', () => {
    const store = createMemoryCacheStore();
    store.rawSet(`${LEDGER_KEY_PREFIX}w`, { format: 9, sentAt: 'nope' });
    store.rawSet(`${LEDGER_KEY_PREFIX}other`, [1, 2, 3]);
    const ledger = ledgerOn(store, 'w');

    expect(ledger.used()).toBe(0);
    ledger.record();
    expect(store.get(`${LEDGER_KEY_PREFIX}w`)).toEqual({
      format: 1,
      sentAt: [0],
    });
  });

  it('deletes window keys with nothing left in the last 24 h when it starts', () => {
    const store = createMemoryCacheStore();
    const timers = createFakeTimers();
    ledgerOn(store, 'old', timers).record();
    timers.advance(USAGE_WINDOW_MS);
    store.rawSet(`${LEDGER_KEY_PREFIX}corrupt`, 'x');
    store.rawSet('technicalCredit.other', 1);

    ledgerOn(store, 'new', timers);

    expect(store.keys()).toEqual(['technicalCredit.other']);
  });

  it('never throws when the store fails, and keeps counting in memory', () => {
    const timers = createFakeTimers();
    const unreadable = ledgerOn(throwingGetStore('read failed'), 'w', timers);
    expect(unreadable.used()).toBe(0);

    const unwritable = ledgerOn(
      rejectingUpdateStore('write failed'),
      'w',
      timers,
    );
    expect(() => unwritable.record()).not.toThrow();
    expect(unwritable.used()).toBe(1);
  });
});
