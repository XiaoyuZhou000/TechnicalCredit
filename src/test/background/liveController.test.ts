import {
  LiveController,
  type LiveControllerOptions,
} from '@/background/live/liveController';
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
