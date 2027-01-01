// The smallest bot that speaks the process protocol. It waits, or with --build deploys its base and builds.
import process from 'node:process';
import { createInterface } from 'node:readline';

const build = process.argv.includes('--build');
const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

for await (const line of createInterface({ input: process.stdin })) {
  if (line === 'BOOT') {
    send({ type: 'ready', protocolVersion: 2, name: 'example', version: '1' });
    continue;
  }
  const { tick, actions } = JSON.parse(line);
  const choice = build ? ['deploy', 'place', 'produce'].map((kind) => actions.find((action) => action.kind === kind)).find(Boolean) : undefined;
  send({ type: 'act', tick, ...(choice === undefined ? { actionIds: [] } : { actionId: choice.id }) });
}
