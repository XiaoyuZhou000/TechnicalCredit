import { analyseForTC } from '@/analyse';
import { startBackgroundAgent } from '@/background/backgroundAgent';
import { register } from '@/registry';
import { callClaude } from '@/utils/claude';

type Handler = (...args: unknown[]) => unknown;

const mockCommands = new Map<string, Handler>();

jest.mock(
  'vscode',
  () => ({
    commands: {
      registerCommand: (id: string, handler: Handler) => {
        mockCommands.set(id, handler);
        return { dispose: () => undefined };
      },
    },
    languages: {
      registerCodeLensProvider: () => ({ dispose: () => undefined }),
    },
  }),
  { virtual: true },
);
jest.mock('@/comment/pendingAnnotation', () => ({
  PendingAnnotation: class {
    dispose(): void {}
  },
}));
jest.mock('@/background/backgroundAgent', () => ({
  startBackgroundAgent: jest.fn(),
}));
jest.mock('@/analyse', () => ({
  analyseForTC: jest.fn(() => Promise.resolve()),
}));
jest.mock('@/utils/claude', () => ({ callClaude: jest.fn() }));

/**
 * Card 18 (BA-18) US5: the extension's own binding of the manual "Analyse for TC" command
 * (`src/registry.ts`). The live gate and the usage limits act only on the client the background
 * wraps (`live.wrap` in `assembleBackground`), so the manual command is never deferred by them as
 * long as it is bound to the unwrapped client and the background is never handed that binding.
 */
describe('end to end: the manual command bypasses the live gate (card 18 US5)', () => {
  it('E2E-42 the manual command is bound to the unwrapped client, and the background is handed no client', async () => {
    const context = { subscriptions: [] as unknown[] };
    register(context as unknown as Parameters<typeof register>[0]);

    const command = mockCommands.get('technicalcredit.analyseForTC');
    expect(command).toBeDefined();
    await command?.();

    expect(analyseForTC).toHaveBeenCalledTimes(1);
    const [controller, client] = jest.mocked(analyseForTC).mock.calls[0];
    // The exact export: no live-controller wrapper, so no gate, no quota and no attempt.
    expect(client).toBe(callClaude);
    expect(startBackgroundAgent).toHaveBeenCalledTimes(1);
    expect(startBackgroundAgent).toHaveBeenCalledWith(context, {
      annotations: controller,
    });
  });
});
