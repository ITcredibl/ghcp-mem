/**
 * The shared store file (`~/.ghcp-mem/sessions.json` by default): the one file the
 * VS Code extension mirrors to, the MCP server reads and writes, and the CI seeder
 * merges into.
 *
 * Every writer holds the same `<file>.lock` for its whole read-merge-write cycle,
 * and commits through a temp file plus rename, so writers take turns instead of
 * overwriting each other. Pure module (no vscode import) so the MCP bundle can use it.
 */
import { createHash, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import { homedir } from 'os';
import { basename, dirname, join, resolve } from 'path';
import type { ContextDatabase } from './types';
import { deserializeDb } from './storageCrypto';

/** How long a writer waits for the lock before reporting the store busy. */
export const LOCK_WAIT_MS = 10_000;
/** A lock its holder has not refreshed for this long belongs to a holder that crashed or stopped. */
export const LOCK_STALE_MS = 30_000;
/** A live holder refreshes its lock this often, far inside LOCK_STALE_MS. */
export const LOCK_HEARTBEAT_MS = 5_000;

export interface LockOptions {
  /** How long to wait for the lock before reporting the store busy. */
  waitMs?: number;
  /** Age, since the last refresh, after which a lock is treated as abandoned. */
  staleMs?: number;
  /** How often a live holder refreshes its lock. Keep it well below staleMs. */
  heartbeatMs?: number;
}

/** A writer that loses the lock race gets one of these from `open(..., 'wx')`. */
const LOCK_CONTENTION = new Set(['EEXIST', 'EPERM', 'EBUSY']);

/**
 * Lock this process currently holds, by resolved store path. Lets the commit
 * verify ownership right before the rename: a holder whose event loop stalled
 * past LOCK_STALE_MS (laptop sleep, debugger pause) has had its lock broken and
 * must not overwrite the writer that took over (T27 in the threat model).
 */
const ACTIVE_LOCKS = new Map<string, { lockPath: string; token: string }>();

export function sharedStorePath(): string {
  return join(homedir(), '.ghcp-mem', 'sessions.json');
}

export function storeSha(payload: string): string {
  return createHash('sha256').update(payload).digest('hex');
}

/** Run `work` while holding the store's lock file. */
export async function withFileLock<T>(
  storePath: string,
  work: () => Promise<T>,
  options: LockOptions = {},
): Promise<T> {
  const lockPath = `${storePath}.lock`;
  const staleMs = options.staleMs ?? LOCK_STALE_MS;
  await fs.mkdir(dirname(storePath), { recursive: true, mode: 0o700 });
  const token = `${process.pid}:${randomUUID()}`;
  const deadline = Date.now() + (options.waitMs ?? LOCK_WAIT_MS);
  for (;;) {
    try {
      const handle = await fs.open(lockPath, 'wx', 0o600);
      await handle.writeFile(token);
      await handle.close();
      break;
    } catch (error) {
      // Windows reports a lock file that is still being deleted as EPERM or EBUSY, not EEXIST.
      if (!LOCK_CONTENTION.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
      await breakIfAbandoned(lockPath, staleMs);
      if (Date.now() > deadline)
        throw new Error('Memory store is busy: another writer holds the lock');
      await new Promise((resolve) => setTimeout(resolve, 20 + Math.random() * 30));
    }
  }
  // Only a holder that has stopped refreshing looks stale; a slow live holder keeps its lock.
  const heartbeat = setInterval(() => {
    const now = new Date();
    void fs.utimes(lockPath, now, now).catch(() => undefined);
  }, options.heartbeatMs ?? LOCK_HEARTBEAT_MS);
  heartbeat.unref();
  ACTIVE_LOCKS.set(resolve(storePath), { lockPath, token });
  try {
    await sweepAbandonedTemps(storePath, staleMs);
    return await work();
  } finally {
    ACTIVE_LOCKS.delete(resolve(storePath));
    clearInterval(heartbeat);
    await releaseOwnLock(lockPath, token);
  }
}

/**
 * Remove a lock whose holder stopped refreshing it. The lock is re-examined just
 * before removal, so one another writer created in the meantime is left in place.
 */
async function breakIfAbandoned(lockPath: string, staleMs: number): Promise<void> {
  const seen = await fs.stat(lockPath).catch(() => undefined);
  if (!seen || Date.now() - seen.mtimeMs <= staleMs) return;
  const now = await fs.stat(lockPath).catch(() => undefined);
  if (now && now.ino === seen.ino && now.mtimeMs === seen.mtimeMs) {
    await fs.unlink(lockPath).catch(() => undefined);
  }
}

async function releaseOwnLock(lockPath: string, token: string): Promise<void> {
  const owner = await fs.readFile(lockPath, 'utf8').catch(() => undefined);
  if (owner === token) await fs.unlink(lockPath).catch(() => undefined);
}

/** Temp files from a writer that died mid-commit. Only old ones go, so a live commit is never touched. */
async function sweepAbandonedTemps(storePath: string, olderThanMs: number): Promise<void> {
  const dir = dirname(storePath);
  const prefix = `${basename(storePath)}.`;
  const names = await fs.readdir(dir).catch((): string[] => []);
  for (const name of names) {
    if (!name.startsWith(prefix) || !name.endsWith('.tmp')) continue;
    const full = join(dir, name);
    const stat = await fs.stat(full).catch(() => undefined);
    if (stat && Date.now() - stat.mtimeMs > olderThanMs) {
      await fs.unlink(full).catch(() => undefined);
    }
  }
}

export type StoreFileRead =
  | { status: 'missing' }
  /** Encrypted with another key, or not a store. Its raw text is returned so it can be kept. */
  | { status: 'unreadable'; raw: string }
  | { status: 'ok'; raw: string; sha: string; db: ContextDatabase };

export async function readStoreFile(storePath: string, key?: Buffer): Promise<StoreFileRead> {
  let raw: string;
  try {
    raw = await fs.readFile(storePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    throw error;
  }
  const db = deserializeDb<ContextDatabase>(raw, key);
  if (!db || !Array.isArray(db.sessions)) return { status: 'unreadable', raw };
  return { status: 'ok', raw, sha: storeSha(raw), db };
}

/**
 * Commit `payload` atomically: readers see the old file or the new one, never a partial write.
 * The temp file is flushed before the rename, so a crash cannot leave the committed name on an empty file.
 *
 * When this process holds the store's lock (`withFileLock`), ownership is re-verified
 * right before the rename. A holder that stalled past LOCK_STALE_MS has had its lock
 * broken by a waiting writer — committing anyway would overwrite that writer's merge
 * with this process's pre-stall view, losing its additions. The commit throws instead;
 * the caller's next cycle re-reads, re-merges and retries. This shrinks the clobber
 * window in threat-model entry T27 from the stall duration to the stat-before-rename gap.
 */
export async function writeStoreFileAtomic(storePath: string, payload: string): Promise<void> {
  await fs.mkdir(dirname(storePath), { recursive: true, mode: 0o700 });
  const tmp = `${storePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    const handle = await fs.open(tmp, 'w', 0o600);
    try {
      await handle.writeFile(payload, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    const held = ACTIVE_LOCKS.get(resolve(storePath));
    if (held) {
      const owner = await fs.readFile(held.lockPath, 'utf8').catch(() => undefined);
      if (owner !== held.token)
        throw new Error(
          'Store lock was lost during this write cycle (holder stalled past the staleness limit and another writer took over). Commit aborted to avoid overwriting that writer; re-read and retry.',
        );
    }
    await fs.rename(tmp, storePath);
  } catch (error) {
    await fs.unlink(tmp).catch(() => undefined);
    throw error;
  }
}
