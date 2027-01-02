export type PluginView = 'marketplace' | 'installed';

export class MissingPlugin extends Error {
  constructor(verb: string, readonly view: PluginView, readonly plugin: string, readonly offered: readonly string[], description: string) {
    super(`${verb} did not find ${JSON.stringify(plugin)} in the ${view} list. It shows ${JSON.stringify(offered)}.\n${description}`);
  }
}
