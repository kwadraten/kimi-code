import type { ModelRequest } from '@moonshot-ai/testkit/model';

interface Progress {
  readonly delayed?: true;
  readonly returnedMs?: number;
}

export type FirstSend = Progress & (
  | { readonly state: 'received'; readonly receivedMs: number; readonly replyStartedMs?: number }
  | { readonly state: 'not-dispatched' | 'no-request' | 'unmatched' }
);

function validTime(value: number | undefined): value is number {
  return value !== undefined && Number.isSafeInteger(value) && value >= 0;
}

export function firstSendOf(value: FirstSend | null | undefined): FirstSend | null | undefined {
  if (value === undefined || value === null) return value;
  const { state, returnedMs, delayed } = value;
  if (returnedMs !== undefined && !validTime(returnedMs)) return undefined;
  const progress: Progress = { returnedMs, delayed: delayed === true ? true : undefined };
  if (state === 'not-dispatched' || state === 'no-request' || state === 'unmatched') return { ...progress, state };
  if (state !== 'received' || !validTime(value.receivedMs)) return undefined;
  const { receivedMs, replyStartedMs } = value;
  return { ...progress, state, receivedMs, replyStartedMs: validTime(replyStartedMs) && replyStartedMs >= receivedMs ? replyStartedMs : undefined };
}

type Receipt = Pick<ModelRequest, 'index' | 'lane' | 'laneIndex' | 'receivedAt' | 'replyStartedAt' | 'userTextsSinceReply'>;

export class FirstSendObserver {
  private returnedMs?: number;
  private boundary?: number;

  constructor(private readonly prompt: string, private readonly start: number) {}

  returned(): void {
    if (this.boundary === undefined) this.returnedMs = Math.round(performance.now() - this.start);
  }

  close(): number {
    this.boundary ??= performance.now();
    return this.boundary;
  }

  result(first: Receipt | undefined): FirstSend {
    const end = this.close();
    const progress: Progress = { returnedMs: this.returnedMs };
    if (!first || first.receivedAt >= end) return { ...progress, state: 'no-request' };
    if (first.receivedAt < this.start || first.index !== 0 || first.lane !== 'main' || first.laneIndex !== 0 ||
        first.userTextsSinceReply.length !== 1 || first.userTextsSinceReply[0] !== this.prompt) {
      return { ...progress, state: 'unmatched' };
    }
    const reply = first.replyStartedAt;
    return {
      ...progress, state: 'received',
      receivedMs: Math.round(first.receivedAt - this.start),
      replyStartedMs: reply !== undefined && reply >= first.receivedAt && reply < end ? Math.round(reply - this.start) : undefined,
    };
  }
}
