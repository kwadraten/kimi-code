import assert from 'node:assert/strict';
import { test } from 'node:test';

import { actionsIn, buildCatalog, projectsOf, rowsOfReadme } from './e2e-catalog.mjs';
import { reportPlan } from './test-infra/plan.mjs';

const CONFIG = [
  "    { name: 'tui', testMatch: [...SCENARIOS], use: { surface: 'tui' } },",
  "    { name: 'tui-kitty', use: { surface: 'tui', variant: 'kitty-keyboard' } },",
  "    { name: 'print', use: { surface: 'print' } },",
].join('\n');

const README = ['# 审批', '', '## 用例', '', '| 场景 | 保障什么 | 来源 | 改动须知 |', '|---|---|---|---|', '| `new-session-asks-again` | 新会话重新问 | #5423 | 契约：批准不跨会话 |'].join('\n');

function listed(annotations, projects = ['tui', 'tui-kitty', 'print']) {
  return {
    suites: [
      {
        file: 'scenarios/approval/new-session-asks-again.spec.ts',
        specs: [{ title: 'asks again', file: 'support/scenario.ts', line: 1388, tests: projects.map((projectName) => ({ projectName, annotations })) }],
      },
    ],
    errors: [],
  };
}

function catalogOf(list) {
  return buildCatalog({
    list,
    projects: projectsOf(CONFIG),
    actionsOf: () => ['approve', 'send'],
    rowsOf: (folder) => (folder === 'scenarios/approval' ? rowsOfReadme(README) : new Map()),
    scenarioFeatures: new Map([['approval/new-session-asks-again.spec.ts', ['A01']]]),
    journeys: [{ id: 'J9', golden: ['approval/new-session-asks-again.spec.ts'] }, { id: 'J1', golden: [], dimensions: [{ scenarios: ['other.spec.ts'] }] }],
    commit: 'abc',
    generatedAt: '2026-12-09T00:00:00.000Z',
  });
}

await test('reads the projects with their surface and variant from the Playwright config', () => {
  assert.deepEqual(projectsOf(CONFIG), [
    { name: 'tui', surface: 'tui', variant: null },
    { name: 'tui-kitty', surface: 'tui', variant: 'kitty-keyboard' },
    { name: 'print', surface: 'print', variant: null },
  ]);
});

await test('the terminal and kimi -p run on Linux, Windows and macOS', () => {
  for (const project of ['tui', 'print']) {
    const platforms = reportPlan().filter(report => report.projects.includes(project)).map(report => report.platform);
    assert.deepEqual(new Set(platforms), new Set(['darwin', 'linux', 'win32']), project);
  }
  assert.ok(!reportPlan({ macos: false }).some(report => report.platform === 'darwin'));
});

await test('gives a scenario its line, intent, features and journeys, and the projects it runs on', () => {
  const catalog = catalogOf(listed([{ type: 'defined at', description: 'scenarios/approval/new-session-asks-again.spec.ts:5' }]));
  assert.deepEqual(catalog.problems, []);
  assert.deepEqual(catalog.cases, [
    {
      id: 'approval/new-session-asks-again.spec.ts › asks again',
      kind: 'scenario',
      file: 'scenarios/approval/new-session-asks-again.spec.ts',
      line: 5,
      title: 'asks again',
      intent: '新会话重新问',
      source: '#5423',
      notes: '契约：批准不跨会话',
      features: ['A01'],
      journeys: ['J9'],
      actions: ['approve', 'send'],
      projects: [
        { project: 'tui', runs: true },
        { project: 'tui-kitty', runs: true },
        { project: 'print', runs: true },
      ],
      platforms: {},
    },
  ]);
});

await test('lists each action a scenario calls on the product once', () => {
  assert.deepEqual(actionsIn("await product.send('a');\nawait product.approve();\nawait product.send('b');\nmodel.script(say('c'));"), ['approve', 'send']);
});

await test('marks the projects a scenario leaves out, with the reason, and the platforms it leaves out', () => {
  const [entry] = catalogOf(
    listed([
      { type: 'not run on surface', description: 'print: no terminal: here' },
      { type: 'not run on variant', description: 'kitty-keyboard: the keys differ' },
      { type: 'not run on platform', description: 'win32: no clipboard' },
    ]),
  ).cases;
  assert.deepEqual(entry.projects, [
    { project: 'tui', runs: true },
    { project: 'tui-kitty', runs: false, reason: 'the keys differ' },
    { project: 'print', runs: false, reason: 'no terminal: here' },
  ]);
  assert.deepEqual(entry.platforms, { win32: 'no clipboard' });
});

await test('reports a scenario missing from its README and the errors Playwright gave while listing', () => {
  const list = listed([]);
  list.suites[0].file = 'scenarios/approval/unlisted.spec.ts';
  list.errors = [{ message: 'SyntaxError: x\n  at y' }];
  assert.deepEqual(catalogOf(list).problems, ['playwright --list: SyntaxError: x', 'approval/unlisted.spec.ts › asks again: the scenario has no row in the case table of scenarios/approval/README.md']);
});
