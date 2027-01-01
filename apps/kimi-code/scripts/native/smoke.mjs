import { execFile } from 'node:child_process';
import { mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { promisify } from 'node:util';

import { writeKimiConfig } from '@moonshot-ai/testkit/fixtures';
import { fakeModelConfig, say, startFakeModel } from '@moonshot-ai/testkit/model';

import { runEarlyInputSmoke } from './smoke-early-input.mjs';
import { appRoot, nativeBinPath, nativeSmokeHome, targetTriple } from './paths.mjs';

const execFileAsync = promisify(execFile);
const target = targetTriple();
const executablePath = nativeBinPath(target);
const smokeHome = nativeSmokeHome();
const packageJson = JSON.parse(await readFile(resolve(appRoot, 'package.json'), 'utf-8'));
const expectedVersion = packageJson.version;

function fail(message) {
  console.error(message);
  process.exit(1);
}

async function ensureExecutableExists() {
  try {
    await stat(executablePath);
  } catch {
    fail(`Native executable not found at ${executablePath}. Run build:native:sea first.`);
  }
}

async function runPromptSmoke() {
  const model = await startFakeModel();
  model.script(say('native smoke reply'));
  await rm(smokeHome, { recursive: true, force: true });
  await mkdir(smokeHome, { recursive: true });
  try {
    await writeKimiConfig(smokeHome, fakeModelConfig(model));
    const output = await runKimiWithEnv(['-p', 'Say hello.'], {
      KIMI_CODE_HOME: smokeHome,
      KIMI_CODE_BASE_URL: model.origin,
      KIMI_CODE_NO_AUTO_UPDATE: '1',
      KIMI_CODE_TRUST_WORKSPACE: '1',
      KIMI_CODE_MODEL_CATALOG_REFRESH_ON_START: '0',
      KIMI_DISABLE_TELEMETRY: '1',
    });
    assertIncludes(output, 'native smoke reply', '-p');
    if (output.includes('ExperimentalWarning')) fail(`-p printed a Node warning:\n${output}`);
    model.verify();
    console.log('prompt smoke passed');
  } finally {
    await model.close();
    await rm(smokeHome, { recursive: true, force: true });
  }
}

async function runKimi(args) {
  try {
    const { stdout, stderr } = await execFileAsync(executablePath, args, {
      cwd: appRoot,
      maxBuffer: 1024 * 1024 * 16,
    });
    return `${stdout}${stderr}`;
  } catch (error) {
    const detail = [error.stdout?.trim(), error.stderr?.trim(), error.message]
      .filter(Boolean)
      .join('\n');
    fail(`Native smoke failed: ${executablePath} ${args.join(' ')}\n${detail}`);
  }
}

async function runKimiWithEnv(args, env) {
  try {
    const { stdout, stderr } = await execFileAsync(executablePath, args, {
      cwd: appRoot,
      env: { ...process.env, ...env },
      maxBuffer: 1024 * 1024 * 16,
    });
    return `${stdout}${stderr}`;
  } catch (error) {
    const detail = [error.stdout?.trim(), error.stderr?.trim(), error.message]
      .filter(Boolean)
      .join('\n');
    fail(`Native smoke failed: ${executablePath} ${args.join(' ')}\n${detail}`);
  }
}

function assertIncludes(output, expected, command) {
  if (!output.includes(expected)) {
    fail(`Native smoke output for "${command}" did not include "${expected}".\n${output}`);
  }
}

await ensureExecutableExists();

const versionOutput = await runKimi(['--version']);
assertIncludes(versionOutput, expectedVersion, '--version');

const helpOutput = await runKimi(['--help']);
assertIncludes(helpOutput, 'Usage: kimi', '--help');

const exportHelpOutput = await runKimi(['export', '--help']);
assertIncludes(exportHelpOutput, 'Usage: kimi export', 'export --help');

const smokeCache = resolve(smokeHome, 'cache');
await rm(smokeHome, { recursive: true, force: true });
await mkdir(smokeCache, { recursive: true });
try {
  const nativeAssetOutput = await runKimiWithEnv(['--version'], {
    KIMI_CODE_CACHE_DIR: smokeCache,
    KIMI_CODE_HOME: smokeHome,
    KIMI_CODE_NATIVE_ASSET_SMOKE: '1',
  });
  assertIncludes(nativeAssetOutput, `Native asset smoke passed: ${target}`, 'native asset smoke');
  assertIncludes(nativeAssetOutput, 'SQLite native smoke passed:', 'SQLite native smoke');
} finally {
  await rm(smokeHome, { recursive: true, force: true });
}

const pluginRoot = resolve(smokeHome, 'plugin');
await rm(smokeHome, { recursive: true, force: true });
await mkdir(pluginRoot, { recursive: true });
try {
  const pluginEntry = resolve(pluginRoot, 'entry.mjs');
  await writeFile(
    pluginEntry,
    'await Promise.resolve();\nconsole.log(`plugin entry ran ${process.argv.slice(2).join(" ")}`);\n',
  );
  const pluginOutput = await runKimiWithEnv(['__plugin_run_node', pluginEntry, 'alpha', 'beta'], {
    KIMI_CODE_HOME: smokeHome,
    KIMI_PLUGIN_ROOT: pluginRoot,
  });
  assertIncludes(pluginOutput, 'plugin entry ran alpha beta', 'plugin node entry');
  if (pluginOutput.trim() !== 'plugin entry ran alpha beta') {
    fail(`The plugin node entry printed more than its own output:\n${pluginOutput}`);
  }
} finally {
  await rm(smokeHome, { recursive: true, force: true });
}

await runPromptSmoke();
await runEarlyInputSmoke(executablePath);

console.log(`Native smoke passed: ${executablePath}`);
process.exit();
