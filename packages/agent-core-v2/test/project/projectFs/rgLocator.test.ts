import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  ensureRgPath,
  getShareBinRgPath,
  type RgProbe,
} from '#/project/projectFs/internal/rgLocator';
import { stubRgProbe } from '../../os/stubs';

function probeWith(
  resolveExitCode: (args: readonly string[]) => number,
): RgProbe & { exec: ReturnType<typeof vi.fn> } {
  return stubRgProbe(resolveExitCode);
}

const platform = process.platform;

afterEach(() => {
  Object.defineProperty(process, 'platform', { value: platform });
  vi.unstubAllEnvs();
});

describe('ensureRgPath cached fallback', () => {
  it('falls back to the cached share bin when rg is not on PATH', async () => {
    vi.stubEnv('PATH', '');
    const probe = probeWith((args) => (args[0] === 'rg' ? -1 : 0));

    const resolution = await ensureRgPath(probe, { allowCachedFallback: true });

    expect(resolution).toEqual({ path: getShareBinRgPath(), source: 'share-bin-cached' });
  });
});

describe('ensureRgPath on Windows', () => {
  it('runs the rg on PATH by its full path, so one in the project folder is not picked up', async () => {
    const bin = mkdtempSync(join(tmpdir(), 'kimi-rg-path-'));
    onTestFinished(() => rmSync(bin, { recursive: true, force: true }));
    const installed = join(bin, 'rg.exe');
    writeFileSync(installed, '', { mode: 0o755 });
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.stubEnv('PATHEXT', '.EXE');
    vi.stubEnv('PATH', bin);
    const probe = probeWith(() => 0);

    await expect(ensureRgPath(probe)).resolves.toEqual({
      path: installed,
      source: 'system-path',
    });

    vi.stubEnv('PATH', '');
    await expect(ensureRgPath(probe)).rejects.toThrow('not available on PATH');
    expect(probe.exec.mock.calls).toEqual([[[installed, '--version']]]);
  });
});
