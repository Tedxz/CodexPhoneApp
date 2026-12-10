import { randomUUID } from 'node:crypto';
import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

/** Write to a private sibling temporary file and atomically replace targetPath. */
export function writeFileAtomicSync(targetPath: string, data: string | Buffer, mode = 0o600): void {
  const temporary = `${targetPath}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, data, { flag: 'wx', mode });
    renameSync(temporary, targetPath);
  } finally {
    try {
      unlinkSync(temporary);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

/** Async sibling-temp atomic replacement with automatic cleanup on failure. */
export async function writeFileAtomic(
  targetPath: string,
  data: string | Buffer,
  options: { mode?: number; ensureDir?: boolean } = {},
): Promise<void> {
  const { mode = 0o600, ensureDir = false } = options;
  if (ensureDir) await mkdir(dirname(targetPath), { recursive: true, mode: 0o700 });
  const temporary = `${targetPath}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, data, { flag: 'wx', mode });
    await rename(temporary, targetPath);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
