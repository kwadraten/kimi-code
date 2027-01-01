import type { RtsEventType } from './roles';

export interface RtsEventHelp {
  readonly example: Readonly<Record<string, unknown>>;
  readonly rules: readonly string[];
}

const COMMIT = '1234567890abcdef1234567890abcdef12345678';
const HASH = COMMIT.padEnd(64, '0');
const REPLAY = { path: 'replays/match-7.json', sha256: HASH };
const CODE = { commit: COMMIT, paths: ['src/methods/hold-then-strike.ts'], packageHash: HASH };
const PACKAGE_HASH_RULE =
  '`packageHash` is the sha256 of the files in `code.paths` at `code.commit`, concatenated in that order.';

export const RTS_EVENT_HELP: Readonly<Partial<Record<RtsEventType, RtsEventHelp>>> = {
  'rts.method-ready.v1': {
    example: {
      method: {
        methodId: 'hold-then-strike',
        version: '1',
        task: 'fight',
        interfaceVersion: 'k1',
        inputs: ['economy'],
        outputs: ['pressure'],
        parameters: [{ id: 'minEconomy', source: 'config', ref: 'data/tactics.json:hold.minEconomy', value: 2 }],
        preconditions: [{ fact: 'economy', op: 'gte', value: { param: 'minEconomy' } }],
        subtasks: [
          { id: 'hold', task: 'regroup' },
          { id: 'strike', task: 'attack', after: ['hold'] },
        ],
        ownership: ['main-army'],
        interruptPoints: ['hold'],
        entryStates: [{ id: 'army-ready', completed: ['hold'] }],
        exitStates: ['struck'],
        code: CODE,
        tests: [{ path: 'tests/hold-then-strike.test.ts' }],
      },
    },
    rules: [
      '`task` is a compound task of the kernel, and every `subtasks[].task` is an atomic or compound task the kernel has. `after` and `interruptPoints` take subtask ids.',
      '`entryStates` is optional and only serves transitions that arrive in the middle of the method: `completed` lists ids of this method\'s own subtasks, together with everything they follow. `start` is reserved.',
      '`requires` lists ids of other methods this one needs, not architecture gaps.',
      PACKAGE_HASH_RULE,
      'A registered method never changes. Give every change a new `version`.',
    ],
  },
  'rts.replay-analysis.v1': {
    example: {
      analysisId: 'match-7-analysis',
      replays: [REPLAY],
      own: { available: true, timeline: [{ frame: 1900, fact: 'first tank started' }], production: 'one factory' },
      enemy: { available: true, timeline: [{ frame: 700, fact: 'second barracks placed' }], army: '14 infantry at 2100' },
      keyEvents: [{ frame: 2900, event: 'infantry attack starts' }],
      hypotheses: [
        {
          enemyPlay: 'early infantry attack',
          verdict: 'PLAUSIBLE',
          support: ['two barracks by frame 700'],
          counterEvidence: ['no scouting recorded'],
          response: 'hold until the attack is beaten, then strike',
        },
      ],
    },
    rules: [
      '`timeline` entries use `fact`; `keyEvents` entries use `event`. `keyEvents` and `hypotheses` belong to the analysis, not to a side.',
      'A side with a timeline needs its replay in `replays`. An enemy timeline needs at least one key event and one hypothesis.',
      'A side without data is `{ "available": false, "reason": "..." }`.',
    ],
  },
  'rts.discipline-report.v1': {
    example: {
      commit: COMMIT,
      dataDriven: {
        dataSources: ['data/tactics.json'],
        reusedApis: ['world.enemy.seen'],
        dynamicDecisions: 'the trigger reads live counts and versioned thresholds',
        gaps: ['rendered-frames'],
      },
      performance: {
        hotPath: 'applicable(), once per planning step',
        complexity: 'O(1)',
        callFrequency: '10 per second',
        budgetMs: 0.1,
        measuredMs: 0.002,
        regression: 'unit tests and a benchmark of 1,000,000 calls',
      },
      visual: { applies: true, available: false, gap: 'rendered-frames' },
    },
    rules: [
      '`commit` is the full hash of your branch tip. Send a new report after every later commit.',
      '`dataDriven.gaps` and `visual.gap` take the `gapId` of gaps you reported with `rts.architecture-gap.v1`, not sentences.',
      '`visual` is `{ "applies": false, "reason" }`, or `{ "applies": true, "available": false, "gap" }`, or `{ "applies": true, "available": true, "frames": [before, after], "observations", "assertions", "corrections" }` after you looked at the frames.',
    ],
  },
  'rts.architecture-gap.v1': {
    example: {
      action: 'report',
      gapId: 'rendered-frames',
      capability: 'rendered frames of a recorded match',
      inputs: ['replay', 'frame number'],
      outputs: ['image file'],
      useCase: 'visual recheck of building placement',
      replayEvidence: [REPLAY],
      performanceBudget: 'offline, under one minute per replay',
      level: 'blocker',
    },
    rules: [
      '`blocker`: the mission cannot be completed without it. `degraded`: the mission can be completed with that part inactive, and promotion waits for an answer. `improvement`: nothing waits for it.',
      'The architecture role answers with `{ "action": "update", "gapId", "status": "accepted" | "resolved" | "declined", "resolution" }`; `resolved` also needs `commit`.',
    ],
  },
  'rts.counter-found.v1': {
    example: {
      counterId: 'flank-beats-hold',
      targets: ['hold-then-strike'],
      failure: 'the army holds at the north entrance while the attack comes from the south',
      reproduction: { map: 'two-rivers', seed: 12, opponent: 'baseline', engineVersion: 'e1', steps: 'play the attack script from frame 2400' },
      replays: [REPLAY],
      uniqueScenarios: ['south-entrance'],
    },
    rules: [
      '`targets` lists the methods it beats. `uniqueScenarios` names what no other counter covers.',
      '`counterMethod` is optional and names a method that answers the attack. Register that method with `rts.method-ready.v1` first.',
    ],
  },
  'rts.transition-found.v1': {
    example: {
      transition: {
        transitionId: 'hold-to-rush',
        version: '1',
        interfaceVersion: 'k1',
        fromMethod: 'hold-then-strike',
        toMethod: 'rush',
        exitState: 'struck',
        guard: [{ fact: 'economy', op: 'gte', value: 2 }],
        bridge: ['regroup'],
        arrivalState: 'start',
        code: CODE,
        tests: [{ path: 'tests/hold-to-rush.test.ts' }],
      },
    },
    rules: [
      '`exitState` is one of the `exitStates` of `fromMethod`. `arrivalState` is `start` or one of the `entryStates` of `toMethod`. `bridge` lists atomic tasks.',
      'Guards use literal values. Both methods must be registered first.',
      PACKAGE_HASH_RULE,
      'A registered transition never changes. Give every change a new `version`.',
    ],
  },
  'rts.evaluation-requested.v1': {
    example: {
      key: {
        genomeHash: HASH,
        libraryHash: HASH,
        transitionSetHash: HASH,
        baseline: 'baseline',
        botBuild: 'build-7',
        candidateCommit: COMMIT,
        interfaceVersion: 'k1',
        engineVersion: 'e1',
        engineMode: 'official',
        panel: 'training',
        maps: ['two-rivers'],
        opponents: ['baseline'],
        seeds: [1, 2],
        pairing: 'swap-seats',
        fidelity: 'L4',
      },
      budget: { matches: 8, wallClockMs: 3_600_000 },
      reason: 'training evidence for the new method',
    },
    rules: [
      '`budget.matches` covers the whole panel: maps × opponents × seeds × 2 for the baseline and the candidate, and × 2 again for `swap-seats`.',
      'The same key is played once. Another request for it joins the running job or returns its evidence.',
    ],
  },
  'rts.validation-failed.v1': {
    example: {
      failureId: 'strike-too-early',
      subject: 'hold-then-strike',
      replays: [REPLAY],
      environment: { engineVersion: 'e1', map: 'two-rivers', seed: 12 },
      cause: 'method',
      detail: 'the strike starts while the base is still under attack',
      responsible: 'strategy',
      level: 'blocker',
    },
    rules: ['`responsible` is the role that has to fix it. Add `responsibleMission` when you know the mission.'],
  },
  'rts.validation-resolution.v1': {
    example: { action: 'fixed', failureId: 'strike-too-early', commit: COMMIT, resolution: 'the strike waits for the hold to end' },
    rules: [
      'The responsible role sends `fixed`. A validation worker then sends `{ "action": "verified", "failureId", "outcome": "resolved" | "still-failing", "evidence": [evidence hashes], "resolution" }`.',
    ],
  },
};
