import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { replaceFile } from '@moonshot-ai/core/utils/fs';

import { RTS_DIR, RTS_JOBS_DIR, RTS_PROMPTS_DIR, RTS_REGISTRY_FILE } from '../protocol/paths';
import { TowerProtocolError, type TowerStore } from '../protocol/store';
import type { TowerState } from '../protocol/types';
import { textHash } from './hash';
import {
  emptyRegistryState,
  RtsRegistryStateSchema,
  type RtsRegistryState,
  type RtsRunRecord,
  type RtsRunUsage,
} from './registryState';
import type { RtsRole } from './roles';

export class RtsRegistry {
  constructor(readonly store: TowerStore) {}

  exists(): boolean {
    return existsSync(this.store.abs(RTS_REGISTRY_FILE));
  }

  async load(): Promise<RtsRegistryState> {
    let raw: string;
    try {
      raw = await readFile(this.store.abs(RTS_REGISTRY_FILE), 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyRegistryState();
      throw error;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (error) {
      throw unreadable(error instanceof Error ? error.message : String(error));
    }
    const parsed = RtsRegistryStateSchema.safeParse(value);
    if (!parsed.success) {
      const [issue] = parsed.error.issues;
      throw unreadable(`${issue?.path.join('.') ?? '(root)'}: ${issue?.message ?? 'invalid'}`);
    }
    return parsed.data;
  }

  async update<T>(mutate: (draft: RtsRegistryState) => T): Promise<T> {
    await mkdir(this.store.abs(RTS_DIR), { recursive: true });
    return this.store.withSidecarLock(RTS_REGISTRY_FILE, async () => {
      const state = await this.load();
      const before = JSON.stringify(state);
      const result = mutate(state);
      if (JSON.stringify(state) === before) return result;
      state.revision += 1;
      await this.write(RTS_REGISTRY_FILE, `${JSON.stringify(state, null, 2)}\n`);
      return result;
    });
  }

  async savePromptText(text: string): Promise<string> {
    const hash = textHash(text);
    const rel = join(RTS_PROMPTS_DIR, `${hash}.md`);
    if (existsSync(this.store.abs(rel))) return hash;
    await mkdir(this.store.abs(RTS_PROMPTS_DIR), { recursive: true });
    await this.write(rel, text);
    return hash;
  }

  async saveJobFile(jobId: string, job: unknown): Promise<string> {
    const rel = `${RTS_JOBS_DIR}/${jobId}.json`;
    await mkdir(this.store.abs(RTS_JOBS_DIR), { recursive: true });
    await this.write(rel, `${JSON.stringify(job, null, 2)}\n`);
    return rel;
  }

  private async write(rel: string, content: string): Promise<void> {
    const file = this.store.abs(rel);
    const temporary = `${file}.tmp-${String(process.pid)}-${randomUUID()}`;
    try {
      await writeFile(temporary, content, 'utf8');
      await replaceFile(temporary, file);
    } catch (error) {
      await rm(temporary, { force: true });
      throw error;
    }
  }
}

function unreadable(detail: string): TowerProtocolError {
  return new TowerProtocolError(
    `the RTS registry ${RTS_REGISTRY_FILE} is unreadable (${detail}) — nothing was written over it; restore the file from a copy, or move it aside to start an empty registry, then retry`,
  );
}

export function missionRunRole(
  registry: RtsRegistryState,
  state: Pick<TowerState, 'createdAt'>,
  missionId: string | undefined,
): RtsRole | undefined {
  if (missionId === undefined) return undefined;
  return registry.runs.findLast(
    (run) => run.tower === state.createdAt && run.missionId === missionId && run.role !== 'reviewer',
  )?.role;
}

export function recordRunUsage(
  registry: RtsRegistryState,
  run: Pick<RtsRunRecord, 'sessionId' | 'agentId'>,
  usage: readonly RtsRunUsage[],
): void {
  registry.runs = registry.runs.map((entry) =>
    entry.sessionId === run.sessionId && entry.agentId === run.agentId ? { ...entry, usage: [...usage] } : entry,
  );
}

export function recordRun(registry: RtsRegistryState, run: RtsRunRecord): void {
  registry.runs = [
    ...registry.runs.filter((entry) => entry.sessionId !== run.sessionId || entry.agentId !== run.agentId),
    run,
  ];
}
