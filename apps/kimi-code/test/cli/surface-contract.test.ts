import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

import { type Command, Help } from 'commander';
import { describe, expect, it } from 'vitest';

import { createProgram } from '#/cli/commands';
import { BUILTIN_SLASH_COMMANDS } from '#/tui/commands/registry';

const REPOSITORY = resolve(import.meta.dirname, '../../../..');
const REMOVED_COMMANDS = ['app', 'install-desktop', 'web', 'remote-control', 'remote', 'rc', 'vis', 'acp', 'exec-server', 'migrate', 'import-sessions'];
const REMOVED_OPTIONS = ['--environment', '--environment-cwd'];
const REMOVED_SLASH_COMMANDS = ['web', 'remote-control', 'rc', 'desktop', 'import-sessions'];
const REMOVED_DIRECTORIES = ['apps/desktop', 'apps/vscode', 'apps/vis', 'packages/acp-server', 'packages/vite-preset', 'packages/kap-server', 'packages/remote-control', 'packages/migration-legacy', 'packages/session-import'];
const REMOVED_SOURCES = ['packages/agent-core-v2/src/remote', 'packages/agent-core-v2/src/os/backends/remote', 'apps/kimi-code/src/cli/exec-server.ts', 'packages/node-sdk/src/exec-server.ts', 'packages/node-sdk/src/ssh-askpass.ts'];

function program(): Command {
  return createProgram(
    '0.0.0-test',
    () => {},
  );
}

function namesOf(commands: readonly { name: string; aliases?: readonly string[] }[]): string[] {
  return commands.flatMap(({ name, aliases }) => [name, ...(aliases ?? [])]);
}

describe('the terminal interface is the only interactive one', () => {
  it('offers exactly the subcommands that do not need another interface', () => {
    const visible = new Help().visibleCommands(program()).map((command) => command.name());
    expect(visible.toSorted()).toEqual([
      'doctor',
      'export',
      'fork',
      'login',
      'provider',
      'session',
      'upgrade',
    ]);
  });

  it('registers none of the removed subcommands, not even hidden', () => {
    const registered = namesOf(program().commands.map((command) => ({ name: command.name(), aliases: command.aliases() })));
    expect(registered.filter((name) => REMOVED_COMMANDS.includes(name))).toEqual([]);
  });

  it('registers none of the removed slash commands', () => {
    const registered = namesOf(BUILTIN_SLASH_COMMANDS);
    expect(registered.filter((name) => REMOVED_SLASH_COMMANDS.includes(name))).toEqual([]);
  });

  it('keeps the options that scripts and other agents run on', () => {
    const options = program().options.map((option) => option.long);
    expect(options).toEqual(
      expect.arrayContaining(['--prompt', '--output-format', '--stdin', '--file', '--session', '--continue', '--model']),
    );
  });

  it.each(REMOVED_OPTIONS)('does not know %s, so a script that still passes it fails instead of running here', (option) => {
    const cli = program().exitOverride().configureOutput({ writeErr: () => {} });
    expect(() => cli.parse(['node', 'kimi', option, 'dev-box'])).toThrow(`unknown option '${option}'`);
  });

  it('has no code left that runs tools on another machine', () => {
    expect(REMOVED_SOURCES.filter((path) => existsSync(resolve(REPOSITORY, path)))).toEqual([]);
  });

  it('has no source folder left for the removed products', () => {
    expect(REMOVED_DIRECTORIES.filter((path) => existsSync(resolve(REPOSITORY, path, 'package.json')))).toEqual([]);
  });
});
