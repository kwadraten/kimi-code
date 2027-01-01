import { mkdir, realpath, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import {
  createGitWorktree,
  fakeMcpServer,
  kimiCliCommand,
  kimiCliEnv,
  kimiServiceStubs,
  readMcpStarts,
  TestProcess,
  writeKimiConfig,
  type McpServerEntry,
  type TestHome,
} from '@moonshot-ai/testkit/fixtures';
import { fakeModelConfig, type FakeModel } from '@moonshot-ai/testkit/model';

const CWD_TOOL = { name: 'get_cwd', description: 'Returns the server process cwd', reply: { text: { cwd: true } } } as const;

export function cwdServer(name: string, startLog: string): McpServerEntry {
  return fakeMcpServer(name, { tools: [CWD_TOOL], startLog });
}

type Checkout = 'main' | 'worktree';
type Place = Checkout | 'src' | 'worktreeSrc';

interface PrintSession {
  readonly session: string;
  readonly cwd: Place;
  readonly servers: Checkout;
}

export const PROJECT_SERVERS: Readonly<Record<Checkout, readonly string[]>> = { main: ['home', 'shared'], worktree: ['worktree'] };

export const SESSIONS: readonly PrintSession[] = [
  { session: 'in the main checkout', cwd: 'main', servers: 'main' },
  { session: 'in a subdirectory', cwd: 'src', servers: 'main' },
  { session: 'in a worktree', cwd: 'worktree', servers: 'worktree' },
  { session: 'in a subdirectory of a worktree', cwd: 'worktreeSrc', servers: 'worktree' },
];

export async function preparePrint(model: FakeModel, testHome: TestHome) {
  await model.listen();
  const root = await realpath(testHome.root);
  const dirs: Readonly<Record<Place, string>> = {
    main: join(root, 'workspace'),
    src: join(root, 'workspace', 'src'),
    worktree: join(root, 'workspace-fix'),
    worktreeSrc: join(root, 'workspace-fix', 'src'),
  };
  await writeKimiConfig(testHome.dataDir, fakeModelConfig(model));
  await createGitWorktree({ main: dirs.main, worktree: dirs.worktree });
  const startLog = join(testHome.root, 'mcp-starts.jsonl');
  const writeMcpJson = async (file: string, name: string) => {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify({
      mcpServers: { [name]: cwdServer(name, startLog) },
    }));
  };
  await writeMcpJson(join(testHome.dataDir, 'mcp.json'), 'user');
  await writeMcpJson(join(dirs.main, '.mcp.json'), 'shared');
  await writeMcpJson(join(dirs.main, '.kimi-code', 'mcp.json'), 'home');
  await writeMcpJson(join(dirs.worktree, '.kimi-code', 'mcp.json'), 'worktree');
  for (const subdir of [dirs.src, dirs.worktreeSrc]) await writeMcpJson(join(subdir, '.kimi-code', 'mcp.json'), 'planted');
  return {
    dirs,
    startLog,
    started: async () => (await readMcpStarts(startLog)).map((start) => `${start.server} ${start.cwd}`).toSorted(),
    start: ({ cwd }: PrintSession, set: Readonly<Record<string, string | undefined>> = {}) =>
      TestProcess.start({
        label: 'kimi -p',
        command: kimiCliCommand(),
        args: ['-p', 'hello'],
        cwd: dirs[cwd],
        env: kimiCliEnv(testHome, set),
        logDir: testHome.root,
        fetchStubs: kimiServiceStubs(),
      }),
  };
}
