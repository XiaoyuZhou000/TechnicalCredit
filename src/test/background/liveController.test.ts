import {
  DEFAULT_PAUSE_MS,
  LiveController,
  RESERVE_PER_ANALYSIS,
  type LiveControllerOptions,
} from '@/background/live/liveController';
import { LiveCallError } from '@/background/live/liveErrors';
import { USAGE_WINDOW_MS, UsageLedger } from '@/background/live/usageLedger';
import { createFakeTimers } from '@/test/background/fakeTimers';
import { createMemoryCacheStore } from '@/test/background/memoryCacheStore';

jest.mock('@/utils/claude', () => {
  throw new Error('@/utils/claude must not be loaded by offline tests');
});

/** Card 15: the live-call gate's state, decided when read (data-model.md LiveGateState). */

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

describe('US1: enablement', () => {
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
    expect(controller.refusal()).toBeUndefined();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('stays closed as "untrusted" in an untrusted workspace, even when enabled', () => {
    const { controller } = setup({ enabled: true, trusted: false });
    expect(controller.gate()).toEqual({ open: false, reason: 'untrusted' });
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

  it('keeps notifying the others when one listener throws', () => {
    const { controller } = setup();
    const heard = jest.fn();
    controller.onChange(() => {
      throw new Error('listener failed');
    });
    controller.onChange(heard);

    controller.changed();

    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('stops notifying after dispose', () => {
    const { controller } = setup();
    const heard = jest.fn();
    controller.onChange(heard);
    controller.dispose();
    controller.changed();
    expect(heard).not.toHaveBeenCalled();
  });
});

/** A fake Claude client: answers `{}`, or throws what the test queues. */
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
const KEY = 'sk-ant-FAKE-KEY-123';

describe('US2: credential states', () => {
  it('reports a missing key as "credential-missing" and admits nothing', () => {
    const { controller } = setup({ enabled: true, key: false });
    expect(controller.gate()).toEqual({
      open: false,
      reason: 'credential-missing',
    });
    expect(controller.status().credential).toBe('missing');
    expect(controller.admits()).toBe(false);
  });

  it('marks the key invalid after exactly one rejected request, and closes the gate', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    fake.failures.push(new LiveCallError('auth', 'Claude API 401'));
    const wrapped = controller.wrap(fake.client);
    const heard = jest.fn();
    controller.onChange(heard);

    await expect(wrapped('s', 'u1', SIGNAL)).rejects.toBeInstanceOf(
      LiveCallError,
    );

    expect(fake.sent).toHaveLength(1);
    expect(controller.status().credential).toBe('invalid');
    expect(controller.gate()).toEqual({
      open: false,
      reason: 'credential-invalid',
    });
    expect(heard).toHaveBeenCalled();
  });

  it('sends nothing more while the key is invalid', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    fake.failures.push(new LiveCallError('auth', 'Claude API 401'));
    const wrapped = controller.wrap(fake.client);
    await wrapped('s', 'u1', SIGNAL).catch(() => undefined);

    await expect(wrapped('s', 'u2', SIGNAL)).rejects.toBeInstanceOf(
      LiveCallError,
    );
    expect(fake.sent).toHaveLength(1);
  });

  it('clears an invalid key on retry', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    fake.failures.push(new LiveCallError('auth', 'Claude API 401'));
    const wrapped = controller.wrap(fake.client);
    await wrapped('s', 'u1', SIGNAL).catch(() => undefined);

    controller.retry();

    expect(controller.gate()).toEqual({ open: true });
    await expect(wrapped('s', 'u2', SIGNAL)).resolves.toEqual({});
  });

  it('passes other failures through without changing the gate', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    fake.failures.push(new Error('boom'));
    await expect(
      controller.wrap(fake.client)('s', 'u', SIGNAL),
    ).rejects.toThrow('boom');
    expect(controller.gate()).toEqual({ open: true });
  });

  it('never puts the key in its status', async () => {
    const { controller } = setup({ enabled: true });
    const fake = fakeClient();
    fake.failures.push(new LiveCallError('auth', 'Claude API 401'));
    await controller
      .wrap(fake.client)('s', 'u', SIGNAL)
      .catch(() => undefined);
    expect(JSON.stringify(controller.status())).not.toContain(KEY);
    expect(JSON.stringify(controller.gate())).not.toContain(KEY);
  });
});

describe('US3: usage limit and reservations', () => {
  function withLedger(used: number) {
    const store = createMemoryCacheStore();
    const timers = createFakeTimers();
    const ledger = new UsageLedger({ store, windowId: 'w', clock: timers });
    for (let i = 0; i < used; i++) {
      ledger.record();
    }
    const controller = new LiveController({
      clock: timers,
      enabled: () => true,
      trusted: () => true,
      credentialPresent: () => true,
      ledger,
    });
    return { controller, ledger, timers };
  }

  it('reserves 48 requests per analysis: 352 used admits, 353 refuses (none running)', () => {
    expect(RESERVE_PER_ANALYSIS).toBe(48);
    expect(withLedger(352).controller.admits()).toBe(true);
    const refused = withLedger(353).controller;
    expect(refused.admits()).toBe(false);
    expect(refused.gate().reason).toBe('limit');
    expect(refused.refusal()).toBe('usage limit reached');
  });

  it('counts running analyses: 304 used admits, 305 refuses with one running', () => {
    const at304 = withLedger(304).controller;
    at304.begin();
    expect(at304.admits()).toBe(true);

    const at305 = withLedger(305).controller;
    at305.begin();
    expect(at305.admits()).toBe(false);
  });

  it('releases a reservation when the analysis ends, once, and notifies', () => {
    const { controller } = withLedger(305);
    const end = controller.begin();
    const heard = jest.fn();
    controller.onChange(heard);
    expect(controller.status().reserved).toBe(48);

    end();
    end();

    expect(controller.status().reserved).toBe(0);
    expect(controller.admits()).toBe(true);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it('records one entry per request it sends, and reports usage', async () => {
    const { controller, ledger } = withLedger(0);
    const fake = fakeClient();
    const wrapped = controller.wrap(fake.client);
    await wrapped('s', 'a', SIGNAL);
    await wrapped('s', 'b', SIGNAL);
    expect(ledger.used()).toBe(2);
    expect(controller.status()).toMatchObject({ used: 2, limit: 400 });
  });

  it('refuses to send once 400 requests are counted, instead of sending', async () => {
    const { controller } = withLedger(400);
    const fake = fakeClient();
    await expect(
      controller.wrap(fake.client)('s', 'u', SIGNAL),
    ).rejects.toMatchObject({
      kind: 'limit',
    });
    expect(fake.sent).toHaveLength(0);
  });

  it('lets a running analysis keep sending while new ones are refused', async () => {
    const { controller } = withLedger(352);
    controller.begin();
    expect(controller.admits()).toBe(false);
    const fake = fakeClient();
    await expect(
      controller.wrap(fake.client)('s', 'u', SIGNAL),
    ).resolves.toEqual({});
    expect(fake.sent).toHaveLength(1);
  });

  it('says when the limit resets, and reopens on one timer at that time', () => {
    const { controller, timers } = withLedger(360);
    const heard = jest.fn();
    controller.onChange(heard);

    expect(controller.refusal()).toBe('usage limit reached');
    // 360 + 48 = 408 > 400: 8 entries must age out; all were sent at 0.
    expect(controller.gate().resetsAt).toBe(USAGE_WINDOW_MS);
    expect(timers.pendingCount).toBe(1);
    controller.refusal();
    expect(timers.pendingCount).toBe(1);

    timers.advance(USAGE_WINDOW_MS);

    expect(controller.admits()).toBe(true);
    expect(heard).toHaveBeenCalled();
    expect(timers.pendingCount).toBe(0);
  });

  it('sets no timer when only running reservations block, and reopens when one ends', () => {
    const { controller, timers } = withLedger(0);
    // 7 running hold 336; an 8th makes 384 and a 9th would need 432 > 400.
    for (let i = 0; i < 7; i++) {
      controller.begin();
    }
    const end = controller.begin();
    expect(controller.admits()).toBe(false);
    expect(controller.gate().resetsAt).toBeUndefined();
    expect(timers.pendingCount).toBe(0);
    end();
    expect(controller.admits()).toBe(true);
  });
});

describe('US5: rate limits and exhausted allowance', () => {
  async function failWith(
    controller: LiveController,
    error: LiveCallError,
  ): Promise<void> {
    const fake = fakeClient();
    fake.failures.push(error);
    await controller
      .wrap(fake.client)('s', 'u', SIGNAL)
      .catch(() => undefined);
  }

  it('pauses for the suggested wait, sends nothing before the end, and reopens on time', async () => {
    const { controller, timers } = setup({ enabled: true });
    const heard = jest.fn();
    controller.onChange(heard);

    await failWith(controller, new LiveCallError('rate-limit', '429', 12_000));

    expect(controller.gate()).toEqual({
      open: false,
      reason: 'paused',
      pausedUntil: 12_000,
    });
    const fake = fakeClient();
    await expect(
      controller.wrap(fake.client)('s', 'u', SIGNAL),
    ).rejects.toBeInstanceOf(LiveCallError);
    expect(fake.sent).toHaveLength(0);

    timers.advance(11_999);
    expect(controller.admits()).toBe(false);
    heard.mockClear();
    timers.advance(1);
    expect(controller.admits()).toBe(true);
    expect(heard).toHaveBeenCalled();
    expect(timers.pendingCount).toBe(0);
  });

  it('pauses 30 s when no wait is suggested, and never more than 60 s', async () => {
    const unknown = setup({ enabled: true }).controller;
    await failWith(unknown, new LiveCallError('rate-limit', '429'));
    expect(unknown.gate().pausedUntil).toBe(DEFAULT_PAUSE_MS);
    expect(DEFAULT_PAUSE_MS).toBe(30_000);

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
    expect(timers.pendingCount).toBe(0);

    controller.retry();
    expect(controller.admits()).toBe(true);
  });

  it('changes nothing for other failures', async () => {
    const { controller, timers } = setup({ enabled: true });
    await failWith(controller, new LiveCallError('other', '500 api_error'));
    expect(controller.gate()).toEqual({ open: true });
    expect(timers.pendingCount).toBe(0);
  });

  it('keeps one timer: the pause first, then the limit reset', async () => {
    const store = createMemoryCacheStore();
    const timers = createFakeTimers();
    const ledger = new UsageLedger({ store, windowId: 'w', clock: timers });
    for (let i = 0; i < 360; i++) {
      ledger.record();
    }
    const controller = new LiveController({
      clock: timers,
      enabled: () => true,
      trusted: () => true,
      credentialPresent: () => true,
      ledger,
    });
    await failWith(controller, new LiveCallError('rate-limit', '429', 10_000));

    expect(controller.gate().reason).toBe('paused');
    expect(timers.pendingCount).toBe(1);

    timers.advance(10_000);
    expect(controller.gate().reason).toBe('limit');
    expect(timers.pendingCount).toBe(1);
  });
});
