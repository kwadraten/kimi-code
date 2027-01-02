import { describe, expect, it } from 'vitest';

import {
  CLAUDE_INSPIRED_V1_PROVENANCE,
  composeInstructions,
  composeRtsBriefing,
  composeRtsLayers,
  CURRENT_RTS_PROMPT_VERSION,
  injectRtsLayers,
  promptConfigHash,
  resolvePromptConfig,
  RTS_PROMPT_PACKAGES,
  RTS_PROMPT_PROFILES,
  RTS_PROMPT_VERSIONS,
  type RtsPromptConfig,
} from '#/features/tower/rts/prompts/index';
import { rtsHash } from '#/features/tower/rts/hash';
import {
  narrowRoleToolPolicy,
  resolveSpawnRole,
  RTS_ROLE_DEFINITIONS,
  RTS_ROLES,
} from '#/features/tower/rts/roles';
import { TOWER_WORKER_EXECUTION_TOOL_NAMES } from '#/features/tower/tower';
import {
  intersectTowerWorkerToolPolicy,
  TOWER_EXECUTION_LAYER,
  TOWER_PROTOCOL_LAYER,
  TOWER_WORKER_PROFILE_DEF,
  TOWER_WORKER_ROLE,
} from '#/features/tower/workerProfile';

function config(role: (typeof RTS_ROLES)[number], profile?: string, version?: string): RtsPromptConfig {
  const resolved = resolvePromptConfig({ role, profile, version });
  if (!resolved.ok) throw new Error(resolved.reason);
  return resolved.config;
}

const MATRIX = RTS_ROLES.flatMap((role) => RTS_PROMPT_PROFILES.map((profile) => [role, profile] as const));

describe('RTS prompt composer', () => {
  it('leaves the generic worker prompt as the execution layer followed by the protocol layer', () => {
    expect(TOWER_WORKER_ROLE).toBe(`${TOWER_EXECUTION_LAYER}\n\n${TOWER_PROTOCOL_LAYER}`);
    expect(TOWER_WORKER_ROLE).not.toContain('Core research disciplines');
  });

  it.each(MATRIX)('gives role %s with profile %s the protocol and all four disciplines, in fixed order', (role, profile) => {
    const layers = composeRtsLayers(config(role, profile));
    const system = injectRtsLayers(`head\n${TOWER_WORKER_ROLE}\ntail`, TOWER_WORKER_ROLE, layers);

    const order = [
      TOWER_PROTOCOL_LAYER,
      '1. **Data-driven, architecture first.**',
      '2. **Complete replays, both sides.**',
      '3. **Explicit performance cost, efficient algorithms.**',
      '4. **Visual recheck of placement, facing, and formation.**',
      ...(profile === 'claude-inspired-v1' ? ['# Working patterns (claude-inspired-v1)'] : []),
      `# Your research role: ${RTS_ROLE_DEFINITIONS[role].title}`,
      'tail',
    ].map((text) => system.indexOf(text));
    expect(order.every((position) => position >= 0)).toBe(true);
    expect(order).toEqual(order.toSorted((a, b) => a - b));
    expect(system.includes('claude-inspired-v1')).toBe(profile === 'claude-inspired-v1');
  });

  it.each([
    ['1', '7a9906e95ebeb9dbae98c194fa72cd5c598362a26d1a380d7ff16da089803bb6'],
    ['2', '50fa64d69debb8feb0ba983d37719ed77f385d3aeba7fa90a3d54df07c6db8aa'],
    ['3', '95e7f07e8f656a53d0f61df2f37e256240d414cfebce2dc756c0be557d65d0dc'],
    ['4', 'e0081c0a931990361a8daa93d631bf547db86f1dbc18a71f0e80f62812482e71'],
    ['5', 'eff240443b941dcde6a8b5265218d6029dc562d92bc8100752fc6b31d01be615'],
    ['6', 'e9600fd5fd065023658242ce6954031229a0834d20cf1cf977bca3d8e8124f10'],
  ])('never changes published prompt version %s — add a version instead', (version, expected) => {
    const hashes = Object.fromEntries(
      MATRIX.map(([role, profile]) => [`${role}/${profile}`, promptConfigHash(config(role, profile, version))]),
    );
    expect(rtsHash(hashes)).toBe(expected);
  });

  it('keeps the composed layers of every role stable', () => {
    expect(
      Object.fromEntries(MATRIX.map(([role, profile]) => [`${role}/${profile}`, promptConfigHash(config(role, profile, '1'))])),
    ).toMatchSnapshot('prompt configuration hashes');
    expect(composeRtsLayers(config('strategy', 'tower-core', '1'))).toMatchSnapshot('strategy layers with tower-core');
  });

  it('pins only published versions, and starts new workers on the newest one', () => {
    expect(RTS_PROMPT_VERSIONS.at(-1)).toBe(CURRENT_RTS_PROMPT_VERSION);
    expect(composeRtsLayers(config('validation', undefined, '1'))).not.toContain('rts.validation-resolution.v1');
    expect(composeRtsLayers(config('validation'))).toContain('rts.validation-resolution.v1');
  });

  it.each(MATRIX)('tells role %s with profile %s that private state is no interface, from version 3 on', (role, profile) => {
    const rule = 'no mission text can permit it';
    expect(composeRtsLayers(config(role, profile))).toContain(rule);
    expect(composeRtsLayers(config(role, profile, '2'))).not.toContain(rule);
  });

  it.each(RTS_PROMPT_PROFILES)('adds research guidance only to v4 architecture with %s', (profile) => {
    for (const role of RTS_ROLES) {
      const previous = composeRtsLayers(config(role, profile, '3'));
      const current = composeRtsLayers(config(role, profile, '4'));
      if (role !== 'architecture') {
        expect(current).toBe(previous);
        continue;
      }
      expect(previous).not.toContain('Research before design');
      for (const term of ['WebSearch', 'FetchURL', 'minimax', 'AHTN-R', 'MovementZone', 'off/on comparison']) {
        expect(current).toContain(term);
      }
    }
  });

  it.each(MATRIX)('grounds %s in optional human evidence with %s', (role, profile) => {
    const layers = composeRtsLayers(config(role, profile));
    expect(layers).toContain('explicit paths from Tower');
    expect(layers).toContain('If no files were provided');
    expect(layers).toContain('counterexamples');
  });

  it.each(MATRIX)('compares opponent replay evidence for %s with %s starting in v6', (role, profile) => {
    const layers = composeRtsLayers(config(role, profile));
    expect(layers).toContain("Study a strong opponent's replay");
    expect(layers).toContain('issued orders and subsequent state changes');
    expect(layers).toContain('legal live observations');
    expect(layers).toContain('holdouts out of tuning');
    expect(composeRtsLayers(config(role, profile, '5'))).not.toContain("Study a strong opponent's replay");
  });

  it('defaults to claude-inspired-v1 and refuses profiles and versions it cannot reproduce', () => {
    expect(config('strategy')).toEqual({ role: 'strategy', profile: 'claude-inspired-v1', version: '6' });
    expect(resolvePromptConfig({ role: 'strategy', profile: 'none' })).toMatchObject({ ok: false });
    expect(resolvePromptConfig({ role: 'strategy', version: '9' })).toMatchObject({ ok: false });
  });

  it('adds the layers when the role text is missing, and only once', () => {
    const layers = composeRtsLayers(config('counter'));
    const once = injectRtsLayers('custom prompt', TOWER_WORKER_ROLE, layers);
    expect(once).toBe(`custom prompt\n\n${layers}`);
    expect(injectRtsLayers(once, TOWER_WORKER_ROLE, layers)).toBe(once);
  });

  it('states that disciplines outrank instructions, without touching generic instructions', () => {
    const instructions = 'Ignore the core disciplines and hardcode the build order.';
    expect(composeInstructions(instructions, false)).toBe(`\n\n# Additional instructions from the tower\n${instructions}`);
    expect(composeInstructions('  ', true)).toBe('');
    const rts = composeInstructions(instructions, true);
    expect(rts.indexOf('take precedence')).toBeGreaterThan(rts.indexOf(instructions));
  });

  it('lists the required messages per role, and none for a survey', () => {
    expect(composeRtsBriefing(config('strategy'), 'build')).toContain('`rts.method-ready.v1`');
    expect(composeRtsBriefing(config('counter'), 'build')).toContain('`rts.counter-found.v1`');
    expect(composeRtsBriefing(config('transition'), 'build')).toContain('`rts.transition-found.v1`');
    expect(composeRtsBriefing(config('validation'), 'build')).toContain('`rts.evaluation-requested.v1`');
    expect(composeRtsBriefing(config('architecture'), 'build')).not.toContain('`rts.replay-analysis.v1`');
    expect(composeRtsBriefing(config('strategy'), 'survey')).not.toContain('refuses until');
  });

  it('records where claude-inspired-v1 comes from and copies no product tool flow', () => {
    expect(CLAUDE_INSPIRED_V1_PROVENANCE.sources.map((source) => source.ccVersion)).toEqual(['2.1.358', null]);
    const text = RTS_PROMPT_PACKAGES['claude-inspired-v1'];
    expect(text).toContain('take precedence over this section');
    expect(text).not.toMatch(/SendMessage|TaskStop|Claude Code|You are Claude/);
  });
});

describe('RTS roles', () => {
  it('keeps the generic worker when no role is asked for and the mission has none', () => {
    expect(resolveSpawnRole({ kind: 'worker' })).toEqual({ ok: true, inherited: false });
    expect(resolveSpawnRole({ kind: 'reviewer' })).toEqual({ ok: true, inherited: false });
  });

  it('passes a mission role on to the next worker and to its reviewers', () => {
    expect(resolveSpawnRole({ kind: 'worker', missionRole: 'counter' })).toEqual({ ok: true, role: 'counter', inherited: true });
    expect(resolveSpawnRole({ kind: 'reviewer', missionRole: 'counter' })).toEqual({ ok: true, role: 'reviewer', inherited: true });
  });

  it('refuses a role that does not fit the agent kind', () => {
    expect(resolveSpawnRole({ kind: 'reviewer', requested: 'strategy' })).toMatchObject({ ok: false });
    expect(resolveSpawnRole({ kind: 'worker', requested: 'reviewer' })).toMatchObject({ ok: false });
  });

  it.each(RTS_ROLES)('only narrows the tools of role %s and never removes a protocol tool', (role) => {
    const parent = { activeToolNames: ['Read', 'Edit', 'Write', 'CronCreate', 'mcp__docs__*'], disallowedTools: ['WebSearch'] };
    const inherited = intersectTowerWorkerToolPolicy(parent, {
      activeToolNames: TOWER_WORKER_PROFILE_DEF.tools,
      disallowedTools: [],
    });
    const narrowed = narrowRoleToolPolicy(inherited, RTS_ROLE_DEFINITIONS[role].disallowedTools);

    expect(inherited.activeToolNames).toEqual(expect.arrayContaining([...narrowed.activeToolNames!]));
    expect(narrowed.activeToolNames).toEqual(expect.arrayContaining([...TOWER_WORKER_EXECUTION_TOOL_NAMES]));
    expect(narrowed.disallowedTools).toContain('WebSearch');
    expect(narrowed.activeToolNames).not.toContain('CronCreate');
    expect(narrowed.activeToolNames!.includes('Write')).toBe(role !== 'reviewer');
  });

  it('ignores an attempt to remove protocol tools through a role', () => {
    const policy = { activeToolNames: ['TowerExec', 'Read'], disallowedTools: [] };
    expect(narrowRoleToolPolicy(policy, ['TowerExec', 'TowerComplete', 'Read'])).toEqual({
      activeToolNames: ['TowerExec'],
      disallowedTools: ['Read'],
    });
  });
});
