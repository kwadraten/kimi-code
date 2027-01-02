import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PromptHarness } from '#/cli/prompt-session';
import { resetKimiRegionCache } from '#/utils/region';

const mocks = vi.hoisted(() => ({ initializeTelemetry: vi.fn() }));

vi.mock('@moonshot-ai/kimi-telemetry', () => ({ initializeTelemetry: mocks.initializeTelemetry }));

describe('initializeCliTelemetry', () => {
  beforeEach(() => {
    vi.stubEnv('KIMI_CODE_OAUTH_HOST', 'https://auth.kimi.com');
    resetKimiRegionCache();
    mocks.initializeTelemetry.mockClear();
  });

  afterEach(() => {
    resetKimiRegionCache();
  });

  async function start(
    config: { defaultModel?: string; telemetry?: boolean },
    firstLaunch = false,
  ): Promise<ReturnType<typeof vi.fn>> {
    const { initializeCliTelemetry } = await import('#/cli/telemetry');
    const track = vi.fn();
    initializeCliTelemetry({
      harness: { homeDir: '/home/.kimi-code', track } as unknown as PromptHarness,
      bootstrap: { homeDir: '/home/.kimi-code', deviceId: 'device-123', firstLaunch },
      config,
      version: '1.2.3',
      uiMode: 'shell',
    });
    return track;
  }

  it('reports the terminal UI under the CLI product identity', async () => {
    const track = await start({ defaultModel: 'kimi-k2', telemetry: true }, true);

    expect(mocks.initializeTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({
        appName: 'kimi-code-cli',
        version: '1.2.3',
        uiMode: 'shell',
        model: 'kimi-k2',
        enabled: true,
        deviceId: 'device-123',
        homeDir: '/home/.kimi-code',
      }),
    );
    expect(track).toHaveBeenCalledWith('first_launch');
  }, 20000);

  it('disables telemetry when config.toml sets telemetry = false', async () => {
    await start({ defaultModel: 'kimi-k2', telemetry: false });

    expect(mocks.initializeTelemetry).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
  });

  it('keeps telemetry on with no model when the config names neither', async () => {
    const track = await start({});

    expect(mocks.initializeTelemetry).toHaveBeenCalledWith(
      expect.objectContaining({ enabled: true, model: undefined }),
    );
    expect(track).not.toHaveBeenCalled();
  });
});
