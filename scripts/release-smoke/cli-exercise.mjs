import { mkdtempSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { run } from './results.mjs';

export function onePass(kind, result) {
  if (kind === 'print') {
    return result.success === true && result.numTotalTests > 0 && result.numPassedTests === 1 &&
      result.numFailedTests === 0 && result.testResults.flatMap(file => file.assertionResults)
        .filter(test => test.status === 'passed' && test.title.startsWith('kimi -p frames text replies')).length === 1;
  }
  return result.stats?.expected === 1 && result.stats.unexpected === 0 && result.stats.flaky === 0 &&
    result.stats.skipped === 0 && result.errors?.length === 0 &&
    result.suites?.some(suite => suite.file === 'scenarios/conversation/chinese-prompt-and-reply.spec.ts' &&
      suite.specs.some(spec => spec.tests.some(test => test.projectName === 'tui' &&
        test.results.length === 1 && test.results[0].status === 'passed')));
}

export function exerciseInstalled(work, entry) {
  const output = mkdtempSync(join(work, 'exercise-'));
  const env = { ...process.env, NODE_PATH: '', TESTKIT_CLI_ENTRY: entry };
  const print = join(output, 'print.json');
  const tui = join(output, 'tui.json');
  const cases = [
    { kind: 'print', dir: 'apps/kimi-code', file: print, args: ['vitest', 'run', 'test/cli/print-output.test.ts', '-t', 'kimi -p frames text replies', '--retry=0', '--reporter=json', '--outputFile', print] },
    { kind: 'tui', dir: 'tests/e2e', file: tui, args: ['playwright', 'test', 'scenarios/conversation/chinese-prompt-and-reply.spec.ts', '--project=tui', '--workers=1', '--retries=0', '--reporter=json', '--output', join(output, 'tui')] },
  ];
  return cases.map(({ kind, dir, file, args }) => {
    const title = `installed CLI: ${kind} scenario`;
    const result = run('pnpm', ['exec', ...args], {
      cwd: resolve(import.meta.dirname, '../..', dir),
      env: { ...env, PLAYWRIGHT_JSON_OUTPUT_FILE: tui },
    });
    if (!result.ok) return { title, passed: false, note: result.note };
    try {
      if (onePass(kind, JSON.parse(readFileSync(file, 'utf8')))) return { title, passed: true, note: '' };
      return { title, passed: false, note: 'Expected one executed, passing scenario' };
    } catch (error) {
      return { title, passed: false, note: `Missing or invalid ${kind} report: ${error.message}` };
    }
  });
}
