import { existsSync } from 'node:fs';

import { until } from '@moonshot-ai/testkit/fixtures';
import { held, say } from '@moonshot-ai/testkit/model';

import type { ScenarioContext, SecondTerminal } from './scenario';

const WAIT_FOR_GATE = "const fs=require('fs');if(fs.existsSync('slow')){fs.writeFileSync('closing','');const open=()=>fs.existsSync('gate');const watcher=fs.watch('.',()=>{if(open())watcher.close()});if(open())watcher.close()}";

export const HELD_CLOSE = { hooks: [{ event: 'SessionEnd', command: `node -e "${WAIT_FOR_GATE}"`, timeout: 30 }] };

export async function holdNextClose(workspace: ScenarioContext<'tui'>['workspace']): Promise<{ reached(): Promise<void>; release(): Promise<void> }> {
  await workspace.write('slow', '');
  return {
    reached: async () => {
      await until('a client to start closing its copy of the session', () => existsSync(workspace.path('closing')) || undefined);
      await workspace.expectFile('closing', '');
    },
    release: async () => {
      await workspace.write('gate', '');
      await workspace.expectFile('slow', '');
      await workspace.expectFile('gate', '');
    },
  };
}

export async function busyTerminal({ product, model, secondTerminal, idleSessionsReleased }: ScenarioContext<'tui'>): Promise<SecondTerminal> {
  model.script(say('Ready.'), held('busy', say('Done over there.')));
  const terminal = await secondTerminal();
  await terminal.send('Get ready.');
  await terminal.waitIdle();
  await product.restart();
  await product.expectTranscript('Ready.');
  await idleSessionsReleased();
  await terminal.send('Keep working.');
  await model.hold('busy').reached();
  return terminal;
}
