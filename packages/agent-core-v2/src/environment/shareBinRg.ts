import { homedir } from 'node:os';
import { join } from 'node:path';

import type { Environment } from './environment';

export function isOpenHarmonyEnvironment(environment?: Environment): boolean {
  if (environment?.host !== undefined) return environment.host.osKind === 'openharmony';
  const platform: string = process.platform;
  return platform === 'openharmony';
}

export function getShareBinRgPath(): string {
  const override = process.env['KIMI_CODE_HOME'];
  if (override !== undefined && override !== '') return join(override, 'bin', rgBinaryName());
  return join(homedir(), '.kimi-code', 'bin', rgBinaryName());
}

function rgBinaryName(): string {
  return process.platform === 'win32' ? 'rg.exe' : 'rg';
}
