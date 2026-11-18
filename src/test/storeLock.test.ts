import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCK_STALE_MS, readStoreFile, withFileLock, writeStoreFileAtomic } from '../storeFile';

function scratchStore(context: { after: (fn: () => void) => void }): {
  directory: string;
  store: string;
} {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-lock-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  return { directory, store: join(directory, 'sessions.json') };
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a live holder that outlasts the stale threshold keeps its lock', async (context) => {
  const { store } = scratchStore(context);
  const order: string[] = [];
  const occupancy = { inside: 0, peak: 0 };
  const enter = (label: string) => {
    occupancy.inside++;
    occupancy.peak = Math.max(occupancy.peak, occupancy.inside);
    order.push(label);
  };
  const options = { staleMs: 400, heartbeatMs: 50, waitMs: 5_000 };
  const first = withFileLock(
    store,
    async () => {
      enter('first');
      await sleep(1_000);
      occupancy.inside--;
    },
    options,
  );
  await sleep(20);
  const second = withFileLock(
    store,
    async () => {
      enter('second');
      occupancy.inside--;
    },
    options,
  );
  await Promise.all([first, second]);
  assert.equal(occupancy.peak, 1, 'two writers held the store at once');
  assert.deepEqual(order, ['first', 'second']);
});

test('releasing a lock never removes one another writer took over', async (context) => {
  const { store } = scratchStore(context);
  const lock = `${store}.lock`;
  await withFileLock(store, async () => {
    writeFileSync(lock, '4242:takeover');
  });
  assert.equal(readFileSync(lock, 'utf8'), '4242:takeover');
});

test('temp files from a crashed commit are swept, recent ones are kept', async (context) => {
  const { directory, store } = scratchStore(context);
  const abandoned = join(directory, 'sessions.json.4242.crashed.tmp');
  const recent = join(directory, 'sessions.json.4343.live.tmp');
  writeFileSync(abandoned, '{"version":2,"sessions":[{"id":"hal');
  writeFileSync(recent, '{"version":2,"sessions":[{"id":"hal');
  const old = new Date(Date.now() - LOCK_STALE_MS - 60_000);
  utimesSync(abandoned, old, old);
  await withFileLock(store, async () => undefined);
  assert.equal(existsSync(abandoned), false);
  assert.equal(existsSync(recent), true);
});

test('a holder whose lock was broken and taken over cannot commit over the new writer', async (context) => {
  const { store } = scratchStore(context);
  const lock = `${store}.lock`;
  const takenOver = JSON.stringify({ version: 2, lastUpdated: 2, sessions: [] });
  await writeStoreFileAtomic(store, takenOver);
  await assert.rejects(
    withFileLock(store, async () => {
      // Simulate a stall past staleMs: a waiting writer broke this lock and
      // acquired its own. The stalled holder's commit must abort, not clobber.
      writeFileSync(lock, '4242:takeover');
      await writeStoreFileAtomic(store, '{"version":2,"lastUpdated":9,"sessions":[]}');
    }),
    /lock was lost/i,
  );
  const read = await readStoreFile(store);
  assert.ok(read.status === 'ok');
  assert.equal(read.raw, takenOver, 'the stalled holder overwrote the takeover writer');
});

test('a commit inside a held lock succeeds, and one outside any lock stays unguarded', async (context) => {
  const { store } = scratchStore(context);
  const underLock = JSON.stringify({ version: 2, lastUpdated: 1, sessions: [] });
  await withFileLock(store, async () => {
    await writeStoreFileAtomic(store, underLock);
  });
  const afterLock = JSON.stringify({ version: 2, lastUpdated: 2, sessions: [] });
  // Tools and tests write without the lock; ownership is only checked while held.
  await writeStoreFileAtomic(store, afterLock);
  const read = await readStoreFile(store);
  assert.ok(read.status === 'ok');
  assert.equal(read.raw, afterLock);
});

test('an interrupted commit leaves the last committed snapshot readable', async (context) => {
  const { directory, store } = scratchStore(context);
  const committed = JSON.stringify({ version: 2, lastUpdated: 1, sessions: [] });
  await writeStoreFileAtomic(store, committed);
  // A crash after the temp write but before the rename leaves only the temp file behind.
  writeFileSync(join(directory, 'sessions.json.5151.interrupted.tmp'), '{"version":2,"sessions":[');
  const read = await readStoreFile(store);
  assert.ok(read.status === 'ok');
  assert.equal(read.raw, committed);
});
