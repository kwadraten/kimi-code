// Builds the headless engine (Rust) and the match judge (.NET 10 SDK) from third_party/ra-arena.
import { spawnSync } from 'node:child_process';
import process from 'node:process';

import { DEFAULT_HOST, DEFAULT_JUDGE, describeEngine, ENGINE_ROOT } from './engine.mjs';

function run(command, args, missing) {
  const result = spawnSync(command, args, { cwd: ENGINE_ROOT, stdio: 'inherit' });
  if (result.error?.code === 'ENOENT') throw new Error(missing);
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed`);
}

run('cargo', ['build', '--release', '--locked', '-p', 'ra-arena-vera'], 'cargo is not installed: see https://rustup.rs');
run(
  'dotnet',
  ['publish', 'dotnet/Arena', '-c', 'Release', '-o', 'runtime/judge', '--nologo', '-v', 'quiet'],
  'dotnet is not installed: the match judge needs the .NET 10 SDK',
);
const { engineVersion } = await describeEngine(DEFAULT_HOST);
process.stdout.write(`engine  ${DEFAULT_HOST}\njudge   ${DEFAULT_JUDGE}\nversion ${engineVersion}\n`);
