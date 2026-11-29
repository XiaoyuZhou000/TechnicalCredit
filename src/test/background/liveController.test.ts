import type { LiveSessionHandle } from '@/background/detector/backgroundDetector';
import {
  DEFAULT_PAUSE_MS,
  LiveController,
  QUOTA_RECHECK_MS,
  RESERVE_PER_ANALYSIS,
  type LiveControllerOptions,
} from '@/background/live/liveController';
import { LiveCallError } from '@/background/live/liveErrors';
import { QuotaLedger, USAGE_WINDOW_MS } from '@/background/live/quotaLedger';
import { MemoryQuotaStore } from '@/background/live/quotaStore';
import {
  createFakeTimers,
  type FakeTimers,
} from '@/test/background/fakeTimers';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/**
 * Card 15 (ARCHITECTURE.md, "Live usage controls (card 15)"): the live-call gate, decided when
 * read, its sessions, and the requests it lets through.
 */

interface World {
  enabled: boolean;
  trusted: boolean;
  key: boolean;
}

function setup(
  initial: Partial<World> = {},
  extra: Partial<LiveControllerOptions> = {},
) {
  const world: World = { enabled: false, trusted: true, key: true, ...initial };
  const timers = createFakeTimers();
  const controller = new LiveController({
    clock: timers,
    enabled: () => world.enabled,
    trusted: () => world.trusted,
    credentialPresent: () => world.key,
    ...extra,
  });
  return { world, timers, controller };
}

/** A controller over a shared in-memory quota, with limits small enough to test. */
function quotaSetup(
  limits: { attemptLimit?: number; requestLimit?: number } = {},
  timers: FakeTimers = createFakeTimers(),
  store = new MemoryQuotaStore(),
) {
  const ledger = new QuotaLedger({
    store,
    windowId: 'w',
    clock: timers,
    reservePerAnalysis: RESERVE_PER_ANALYSIS,
    ...limits,
  });
  const controller = new LiveController({
    clock: timers,
    enabled: () => true,
    trusted: () => true,
    credentialPresent: () => true,
    ledger,
  });
  return { controller, ledger, timers, store };
}

/** A fake Claude client: answers `{}`, or rejects with what the test queues. */
function fakeClient() {
  const sent: string[] = [];
  const failures: unknown[] = [];
  const client = (
    _system: string,
    user: string,
    _signal: AbortSignal,
  ): Promise<unknown> => {
    sent.push(user);
    const failure = failures.shift();
    return failure === undefined
      ? Promise.resolve({})
      : Promise.reject(failure);
  };
  return { client, sent, failures };
}

const SIGNAL = new AbortController().signal;

const tick = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

/** Runs `requests` requests inside one admitted analysis, as the real detector would. */
async function analysis(
  controller: LiveController,
  client: ReturnType<typeof fakeClient>['client'],
  requests: number,
): Promise<{ session: LiveSessionHandle | undefined; errors: unknown[] }> {
  const session = await controller.begin();
  const errors: unknown[] = [];
  if (session === undefined) {
    return { session, errors };
  }
  const wrapped = controller.wrap(client);
  await session.run(async () => {
    for (let i = 0; i < requests; i++) {
      await wrapped('s', `${i}`, SIGNAL).catch((error: unknown) =>
        errors.push(error),
      );
    }
  });
  session.end();
  await tick();
  return { session, errors };
}

describe('enablement', () => {
  it('is off by default, with reason "off"', () => {
    const { controller } = setup();
    expect(controller.gate()).toEqual({ open: false, reason: 'off' });
    expect(controller.admits()).toBe(false);
    expect(controller.refusal()).toBe('live analysis off');
    expect(controller.status().enabled).toBe(false);
  });

  it('opens once enabled with every other reason clear, and notifies listeners once', () => {
    const { world, controller } = setup();
    const heard = jest.fn();
    controller.onChange(heard);
    world.enabled = true;
    controller.changed();
    expect(controller.gate()).toEqual({ open: true });
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('stays closed as "untrusted" in an untrusted workspace, even when enabled', () => {
    expect(setup({ enabled: true, trusted: false }).controller.gate()).toEqual({
      open: false,
      reason: 'untrusted',
    });
  });

  it('checks reasons in order: off before untrusted before a missing key', () => {
    expect(
      setup({ enabled: false, trusted: false, key: false }).controller.gate()
        .reason,
    ).toBe('off');
    expect(
      setup({ enabled: true, trusted: false, key: false }).controller.gate()
        .reason,
    ).toBe('untrusted');
  });

  it('keeps notifying the others when one listener throws, and stops after dispose', () => {
    const { controller } = setup();
    const heard = jest.fn();
    controller.onChange(() => {
      throw new Error('listener failed');
    });
    controller.onChange(heard);
    controller.changed();
    expect(heard).toHaveBeenCalledTimes(1);
    controller.dispose();
    controller.changed();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('marks a running session interrupted when live analysis is disabled', async () => {
    const { world, controller } = setup({ enabled: true });
    const session = await controller.begin();
    world.enabled = false;
    controller.disable();
    expect(session?.interrupted()).toBe(true);
  });

  it('refuses to send a request outside an admitted analysis', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    await expect(
      controller.wrap(fake.client)('s', 'u', SIGNAL),
    ).rejects.toBeInstanceOf(LiveCallError);
    expect(fake.sent).toHaveLength(0);
  });
});

describe('credential states', () => {
  it('reports a missing key and starts nothing', async () => {
    const { controller } = setup({ enabled: true, key: false });
    expect(controller.gate()).toEqual({
      open: false,
      reason: 'credential-missing',
    });
    expect(controller.status().credential).toBe('missing');
    expect(await controller.begin()).toBeUndefined();
  });

  it('marks the key invalid on a rejection, closes the gate, and interrupts the session', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    fake.failures.push(new LiveCallError('auth', 'Claude API 401'));

    const { session } = await analysis(controller, fake.client, 1);

    expect(controller.status().credential).toBe('invalid');
    expect(controller.gate()).toEqual({
      open: false,
      reason: 'credential-invalid',
    });
    expect(session?.interrupted()).toBe(true);
  });

  it('starts no further analysis while the key is invalid, and stops the rest of this one', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    fake.failures.push(new LiveCallError('auth', 'Claude API 401'));
    // Requests already in flight when the 401 arrives may be sent; later ones are not.
    await analysis(controller, fake.client, 3);
    expect(fake.sent).toHaveLength(1);
    expect(await controller.begin()).toBeUndefined();
  });

  it('clears an invalid key on retry', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    fake.failures.push(new LiveCallError('auth', 'Claude API 401'));
    await analysis(controller, fake.client, 1);
    controller.retry();
    expect(controller.gate()).toEqual({ open: true });
    expect(await controller.begin()).toBeDefined();
  });

  it('passes other failures through without changing the gate or interrupting', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    fake.failures.push(new Error('boom'));
    const { session, errors } = await analysis(controller, fake.client, 1);
    expect(errors).toHaveLength(1);
    expect(controller.gate()).toEqual({ open: true });
    expect(session?.interrupted()).toBe(false);
  });
});

describe('400 paid attempts and a 3,200-request ceiling', () => {
  it('counts an attempt on its first request, and every request', async () => {
    const { controller } = quotaSetup();
    await analysis(controller, fakeClient().client, 8);
    expect(controller.status()).toMatchObject({
      attempts: { used: 1, reserved: 0, limit: 400 },
      requests: { used: 8, reserved: 0, limit: 3_200 },
    });
  });

  it('charges no attempt for an analysis that sends nothing', async () => {
    const { controller } = quotaSetup();
    await analysis(controller, fakeClient().client, 0);
    expect(controller.status().attempts?.used).toBe(0);
  });

  it('admits the last attempt and refuses the next, with a reset time', async () => {
    const { controller } = quotaSetup({ attemptLimit: 2 });
    const fake = fakeClient();
    await analysis(controller, fake.client, 1);
    await analysis(controller, fake.client, 1);
    expect(controller.gate()).toEqual({
      open: false,
      reason: 'limit',
      resetsAt: USAGE_WINDOW_MS,
    });
    expect(controller.refusal()).toBe('usage limit reached');
    expect(await controller.begin()).toBeUndefined();
  });

  it('reserves an attempt and 48 requests while admitted, so no analysis runs out part-way', async () => {
    const { controller } = quotaSetup({ requestLimit: 100 });
    const first = await controller.begin();
    const second = await controller.begin();
    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(controller.status()).toMatchObject({
      attempts: { reserved: 2 },
      requests: { reserved: 96 },
    });
    expect(await controller.begin()).toBeUndefined();
    first?.end();
    await tick();
    expect(controller.admits()).toBe(true);
  });

  it('reopens on its one timer when the limit resets', async () => {
    const { controller, timers } = quotaSetup({ attemptLimit: 1 });
    await analysis(controller, fakeClient().client, 1);
    const heard = jest.fn();
    controller.onChange(heard);
    expect(controller.refusal()).toBe('usage limit reached');
    expect(timers.pendingCount).toBe(1);
    controller.refusal();
    expect(timers.pendingCount).toBe(1);

    timers.advance(USAGE_WINDOW_MS);

    expect(controller.admits()).toBe(true);
    expect(heard).toHaveBeenCalled();
  });

  it("re-checks every 30 s when only another window's reservation blocks", async () => {
    const timers = createFakeTimers();
    const store = new MemoryQuotaStore();
    const other = quotaSetup({ attemptLimit: 1 }, timers, store);
    const mine = quotaSetup({ attemptLimit: 1 }, timers, store);
    const held = await other.controller.begin();
    mine.ledger.invalidate();
    expect(mine.controller.refusal()).toBe('usage limit reached');
    expect(mine.controller.gate().resetsAt).toBeUndefined();
    held?.end();
    await tick();
    const heard = jest.fn();
    mine.controller.onChange(heard);
    timers.advance(QUOTA_RECHECK_MS);
    expect(heard).toHaveBeenCalled();
    expect(mine.controller.admits()).toBe(true);
  });
});

describe('fails closed on the usage record', () => {
  it('stays closed on an unreadable record, and says why', async () => {
    const store = new MemoryQuotaStore();
    store.rawSet('corrupt');
    const { controller } = quotaSetup({}, createFakeTimers(), store);
    expect(controller.gate()).toEqual({
      open: false,
      reason: 'quota-unavailable',
    });
    expect(controller.refusal()).toBe('usage record unavailable');
    expect(await controller.begin()).toBeUndefined();
  });

  it('does not send a request it cannot record, closes the gate, and interrupts the session', async () => {
    const { controller, store } = quotaSetup();
    const fake = fakeClient();
    const session = await controller.begin();
    store.failWrites = true;
    const errors: unknown[] = [];
    await session?.run(() =>
      controller
        .wrap(fake.client)('s', 'u', SIGNAL)
        .catch((error: unknown) => {
          errors.push(error);
        }),
    );
    expect(fake.sent).toHaveLength(0);
    expect(errors).toHaveLength(1);
    expect(controller.gate().reason).toBe('quota-unavailable');
    expect(session?.interrupted()).toBe(true);
  });

  it('reopens only once a re-check can read, lock and save the record', async () => {
    const { controller, store, timers } = quotaSetup();
    store.failWrites = true;
    // Admission can't save its reservation, so nothing starts and the gate closes.
    expect(await controller.begin()).toBeUndefined();
    expect(controller.gate().reason).toBe('quota-unavailable');

    timers.advance(QUOTA_RECHECK_MS);
    await tick();
    expect(controller.gate().reason).toBe('quota-unavailable');

    store.failWrites = false;
    timers.advance(QUOTA_RECHECK_MS);
    await tick();
    expect(controller.gate()).toEqual({ open: true });
  });
});

describe('rate limits and exhausted allowance', () => {
  async function failWith(controller: LiveController, error: LiveCallError) {
    const fake = fakeClient();
    fake.failures.push(error);
    return analysis(controller, fake.client, 1);
  }

  it('pauses for the suggested wait, admits nothing before the end, and reopens on time', async () => {
    const { controller, timers } = setup({ enabled: true });
    const { session } = await failWith(
      controller,
      new LiveCallError('rate-limit', '429', 12_000),
    );
    expect(session?.interrupted()).toBe(true);
    expect(controller.gate()).toEqual({
      open: false,
      reason: 'paused',
      pausedUntil: 12_000,
    });
    timers.advance(11_999);
    expect(controller.admits()).toBe(false);
    timers.advance(1);
    expect(controller.admits()).toBe(true);
    expect(timers.pendingCount).toBe(0);
  });

  it('pauses 30 s when no wait is suggested, and never more than 60 s', async () => {
    const unknown = setup({ enabled: true }).controller;
    await failWith(unknown, new LiveCallError('rate-limit', '429'));
    expect(unknown.gate().pausedUntil).toBe(DEFAULT_PAUSE_MS);
    const long = setup({ enabled: true }).controller;
    await failWith(long, new LiveCallError('rate-limit', '429', 600_000));
    expect(long.gate().pausedUntil).toBe(60_000);
  });

  it('stops on an exhausted allowance until the engineer retries', async () => {
    const { controller, timers } = setup({ enabled: true });
    await failWith(
      controller,
      new LiveCallError('allowance', '400 billing_error'),
    );
    expect(controller.gate()).toEqual({
      open: false,
      reason: 'allowance-exhausted',
    });
    timers.advance(USAGE_WINDOW_MS);
    expect(controller.admits()).toBe(false);
    controller.retry();
    expect(controller.admits()).toBe(true);
  });
});

describe('timing: the gate closing while a request or admission waits', () => {
  it('does not send a recorded request if the gate closed while it was being recorded', async () => {
    const { controller, store } = quotaSetup();
    const fake = fakeClient();
    const session = await controller.begin();
    const release = store.hold();
    const pending = session?.run(() =>
      controller.wrap(fake.client)('s', 'u', SIGNAL),
    );

    controller.disable();
    release();

    await expect(pending).rejects.toBeInstanceOf(LiveCallError);
    expect(fake.sent).toHaveLength(0);
    expect(session?.interrupted()).toBe(true);
  });

  it('does not send a recorded request if the analysis was cancelled meanwhile', async () => {
    const { controller, store } = quotaSetup();
    const fake = fakeClient();
    const session = await controller.begin();
    const abort = new AbortController();
    const release = store.hold();
    const pending = session?.run(() =>
      controller.wrap(fake.client)('s', 'u', abort.signal),
    );

    abort.abort();
    release();

    await expect(pending).rejects.toBeDefined();
    expect(fake.sent).toHaveLength(0);
  });

  it('gives the reservation back and starts nothing if the gate closed during admission', async () => {
    const { controller, store, ledger } = quotaSetup();
    const release = store.hold();
    const admitting = controller.begin();

    controller.disable();
    release();

    expect(await admitting).toBeUndefined();
    ledger.invalidate();
    expect(ledger.view()).toMatchObject({
      attemptsReserved: 0,
      requestsReserved: 0,
    });
  });

  it('closes the gate in memory at once on Disable, before the setting is saved', () => {
    const { controller } = setup({ enabled: true });
    controller.disable();
    // The saved setting still says enabled; the in-memory choice wins.
    expect(controller.gate()).toEqual({ open: false, reason: 'off' });
    controller.enable();
    expect(controller.gate()).toEqual({ open: true });
  });

  it('marks the session interrupted when its lease expired, and sends nothing', async () => {
    const timers = createFakeTimers();
    const { controller } = quotaSetup({}, timers);
    const fake = fakeClient();
    const session = await controller.begin();
    timers.advance(10 * 60 * 1000);
    await expect(
      session?.run(() => controller.wrap(fake.client)('s', 'u', SIGNAL)),
    ).rejects.toMatchObject({ kind: 'limit' });
    expect(fake.sent).toHaveLength(0);
    expect(session?.interrupted()).toBe(true);
  });
});
