import { installedCorpusText, type ReleasedCorpus, type TestHome } from '@moonshot-ai/testkit/fixtures';
import type { ViewMessage } from '@moonshot-ai/testkit/model';

import type { ShownTurn } from './engine';

export interface ContextMessage {
  readonly role: ViewMessage['role'];
  readonly text: string;
  readonly calls?: ViewMessage['calls'];
  readonly callId?: string;
}

interface RecordedItem {
  readonly type: string;
  readonly item_id: string;
  readonly text?: string;
  readonly name?: string;
  readonly input?: unknown;
  readonly output?: string;
  readonly outcome?: string;
}

export interface RecordedTurn {
  readonly kind?: string;
  readonly items: readonly RecordedItem[];
}

export type ComparableTurn = Pick<ShownTurn, 'prompt' | 'answers'> & {
  readonly tools: readonly { readonly id: string; readonly name: string; readonly input: unknown; readonly failed: boolean }[];
};

export function contextOf(messages: readonly ViewMessage[]): ContextMessage[] {
  return messages.filter((message) => message.role !== 'system').map(({ role, text, calls, callId }) => ({
    role,
    text,
    ...(calls.length === 0 ? {} : { calls }),
    ...(callId === undefined ? {} : { callId }),
  }));
}

export async function expectedOf<T>(corpus: ReleasedCorpus, name: string, home: TestHome): Promise<T> {
  return JSON.parse(await installedCorpusText(corpus, `expected/${name}.json`, home)) as T;
}

export function comparableShown(turns: readonly ShownTurn[]): ComparableTurn[] {
  return turns.map(({ prompt, answers, tools }) => ({
    prompt,
    answers,
    tools: tools.map(({ id, name, input, failed }) => ({ id, name, input, failed })).toSorted(byId),
  }));
}

export function comparableRecorded(turns: readonly RecordedTurn[]): ComparableTurn[] {
  const groups: { prompt: string; answers: string[]; tools: { id: string; name: string; input: unknown; failed: boolean }[] }[] = [];
  for (const item of turns.flatMap(({ items }) => items)) {
    if (item.type === 'user_message') groups.push({ prompt: item.text ?? '', answers: [], tools: [] });
    const group = groups.at(-1);
    if (group === undefined) continue;
    if (item.type === 'assistant_message') group.answers.push(item.text ?? '');
    if (item.type === 'tool_call') group.tools.push({ id: item.item_id, name: item.name ?? '', input: item.input, failed: item.outcome !== 'completed' });
  }
  return groups.map((group) => ({ ...group, tools: group.tools.toSorted(byId) }));
}

export function recordedOutputs(turns: readonly RecordedTurn[]): ReadonlyMap<string, string> {
  return new Map(turns.flatMap(({ items }) => items.flatMap((item) => (item.type === 'tool_call' && item.output !== undefined ? [[item.item_id, item.output] as const] : []))));
}

function byId(a: { readonly id: string }, b: { readonly id: string }): number {
  return a.id.localeCompare(b.id);
}
