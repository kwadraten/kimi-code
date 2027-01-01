void startTerminalOrCommand();

async function startTerminalOrCommand(): Promise<void> {
  const { showEarlyInput } = await import('./early-input/show');
  await showEarlyInput();
  const { getEarlyInput } = await import('./early-input/slot');
  const early = getEarlyInput();
  if (early !== undefined) await loadInSlices(early);
  const { main } = await import('./cli/main');
  await early?.drawWaitingKeys();
  main();
}

async function loadInSlices(early: { drawWaitingKeys(): Promise<void> }): Promise<void> {
  const slices = [
    () => import('@moonshot-ai/agent-core-v2'),
    () => import('@moonshot-ai/kimi-code-sdk'),
    () => import('./tui/index'),
  ];
  for (const load of slices) {
    await early.drawWaitingKeys();
    await load();
  }
  await early.drawWaitingKeys();
}
