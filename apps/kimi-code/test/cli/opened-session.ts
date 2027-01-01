import { createKimiHarness, type Event, type KimiHarness, type Session } from '@moonshot-ai/kimi-code-sdk';
import { TIMEOUTS, waitForEvent, type TestHome } from '@moonshot-ai/testkit/fixtures';

import { createKimiCodeHostIdentity } from '#/cli/host-identity';

type TurnEnded = Extract<Event, { readonly type: 'turn.ended' }>;

export async function withHarness<T>(home: TestHome, use: (harness: KimiHarness) => Promise<T>): Promise<T> {
  const harness = createKimiHarness({ homeDir: home.dataDir, identity: createKimiCodeHostIdentity() });
  try {
    return await use(harness);
  } finally {
    await harness.close();
  }
}

export function startSession(home: TestHome, prepare: (session: Session) => Promise<void>): Promise<string> {
  return withHarness(home, async (harness) => {
    const session = await harness.createSession({ workDir: home.workspace });
    await prepare(session);
    return session.id;
  });
}

export function reopenSession<T>(home: TestHome, id: string, use: (session: Session) => Promise<T>): Promise<T> {
  return withHarness(home, async (harness) => use(await harness.resumeSession({ id })));
}

export function runTurn(session: Session, prompt: string): Promise<TurnEnded['reason']> {
  return waitForEvent<TurnEnded['reason']>((settle, fail) => {
    const unsubscribe = session.onEvent((event) => {
      if (event.type === 'turn.ended' && event.agentId === 'main') settle(event.reason);
    });
    session.prompt(prompt).catch(fail);
    return unsubscribe;
  }, { timeoutMs: TIMEOUTS.server, describe: () => `the turn in ${session.id} to end` });
}
