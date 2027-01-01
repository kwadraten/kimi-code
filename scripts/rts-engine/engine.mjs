import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import process from 'node:process';
import { pipeline } from 'node:stream/promises';

export const ENGINE_ROOT = resolve(import.meta.dirname, '../../third_party/ra-arena');
const EXE = process.platform === 'win32' ? '.exe' : '';
export const DEFAULT_HOST = join(ENGINE_ROOT, `target/release/ra-arena-vera${EXE}`);
export const DEFAULT_JUDGE = join(ENGINE_ROOT, `runtime/judge/RaArena${EXE}`);

export async function sha256(file) {
  const hash = createHash('sha256');
  await pipeline(createReadStream(file), hash);
  return hash.digest('hex');
}

export function engineVersionId(versionLine, hostHash) {
  const vera = /\bvera=([\w.-]+)/.exec(versionLine)?.[1];
  const patch = /\bpatch=([\w.-]+)/.exec(versionLine)?.[1];
  if (vera === undefined || patch === undefined) throw new Error(`the engine reports an unknown version: ${versionLine.slice(0, 120)}`);
  return `vera-${vera}/${patch}/${hostHash.slice(0, 12)}`;
}

export async function describeEngine(host) {
  if (!existsSync(host)) throw new Error(`no engine at ${host} — build it with "node scripts/rts-engine/build.mjs"`);
  const versionLine = execFileSync(host, ['--version'], { encoding: 'utf8' }).trim();
  const hash = await sha256(host);
  return { engineVersion: engineVersionId(versionLine, hash), versionLine: versionLine.split(';').slice(0, 2).join(';') + ')', sha256: hash };
}
