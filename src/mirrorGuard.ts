/**
 * Keeps a copy of shared-store contents that this process cannot read or merge
 * (another encryption key, a corrupt file) before the file is replaced. Readable
 * contents are merged instead, so they need no copy.
 */
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { join } from 'path';

const KEEP_PRESERVED = 10;

/** Write `raw` into `backupDir`, keep only the newest copies, and return the new file's path. */
export async function preserveUnmergeableMirror(
  raw: string,
  backupDir: string,
  now = Date.now(),
): Promise<string> {
  await fs.mkdir(backupDir, { recursive: true, mode: 0o700 });
  const sha = createHash('sha256').update(raw).digest('hex');
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-');
  const file = join(backupDir, `external-${stamp}-${sha.slice(0, 8)}.json`);
  await fs.writeFile(file, raw, { encoding: 'utf8', mode: 0o600 });

  const preserved = (await fs.readdir(backupDir))
    .filter((name) => name.startsWith('external-') && name.endsWith('.json'))
    .sort();
  for (const old of preserved.slice(0, Math.max(0, preserved.length - KEEP_PRESERVED))) {
    await fs.unlink(join(backupDir, old)).catch(() => undefined);
  }
  return file;
}
