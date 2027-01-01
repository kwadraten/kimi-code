import { chmod, mkdir, mkdtemp, rename, rm } from 'node:fs/promises';

import { join } from 'pathe';

export async function stageAndInstallBinary(
  binDir: string,
  binName: string,
  writeStaged: (staged: string) => Promise<void>,
): Promise<string> {
  await mkdir(binDir, { recursive: true });
  const destination = join(binDir, binName);
  const installDir = await mkdtemp(join(binDir, `.${binName}-install-`));
  const staged = join(installDir, binName);
  try {
    await writeStaged(staged);
    await chmod(staged, 0o755);
    await rename(staged, destination);
  } finally {
    await rm(installDir, { recursive: true, force: true });
  }
  return destination;
}
