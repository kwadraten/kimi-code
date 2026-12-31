import { rtsHash } from './hash';
import {
  CORE_DISCIPLINES_VERSION,
  promptConfigHash,
  resolvePromptConfig,
  type RtsPromptConfig,
} from './prompts/index';
import type { RtsRunRecord } from './registryState';
import type { RtsRole } from './roles';

export interface PromptExperimentInput {
  readonly experimentId: string;
  readonly role: RtsRole;
  readonly model: string;
  readonly effort: string;
  readonly tools: readonly string[];
  readonly interfaceVersion: string;
  readonly tasks: readonly string[];
  readonly fixedMatches: number;
  readonly fixedTokens: number;
}

export interface PromptExperimentArm {
  readonly arm: 'A' | 'B';
  readonly budget: { readonly kind: 'matches' | 'tokens'; readonly amount: number };
  readonly prompt: RtsPromptConfig;
  readonly promptConfigHash: string;
}

export interface PromptExperiment {
  readonly experimentId: string;
  readonly controlsHash: string;
  readonly disciplinesVersion: string;
  readonly arms: readonly PromptExperimentArm[];
}

export function createPromptExperiment(input: PromptExperimentInput): PromptExperiment {
  const { experimentId, fixedMatches, fixedTokens, ...controls } = input;
  const arm = (name: 'A' | 'B', profile: string, kind: 'matches' | 'tokens'): PromptExperimentArm => {
    const resolved = resolvePromptConfig({ role: input.role, profile });
    if (!resolved.ok) throw new TypeError(resolved.reason);
    return {
      arm: name,
      budget: { kind, amount: kind === 'matches' ? fixedMatches : fixedTokens },
      prompt: resolved.config,
      promptConfigHash: promptConfigHash(resolved.config),
    };
  };
  return {
    experimentId,
    controlsHash: rtsHash(controls),
    disciplinesVersion: CORE_DISCIPLINES_VERSION,
    arms: (['matches', 'tokens'] as const).flatMap((kind) => [
      arm('A', 'tower-core', kind),
      arm('B', 'claude-inspired-v1', kind),
    ]),
  };
}

export function experimentRunProblems(
  experiment: PromptExperiment,
  runs: readonly RtsRunRecord[],
): string[] {
  const hashes = new Set(experiment.arms.map((arm) => arm.promptConfigHash));
  const problems = runs
    .filter((run) => !hashes.has(run.promptConfigHash))
    .map((run) => `run ${run.name} used prompt configuration ${run.promptConfigHash.slice(0, 12)}, which is in neither arm`);
  for (const field of ['model', 'thinking'] as const) {
    if (new Set(runs.map((run) => run[field])).size > 1) problems.push(`the runs differ in ${field}`);
  }
  return problems;
}
