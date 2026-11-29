import {
  LiveController,
  type LiveControllerOptions,
} from '@/background/live/liveController';
import { LiveCallError } from '@/background/live/liveErrors';
import { createFakeTimers } from '@/test/background/fakeTimers';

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
