import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOCK_STALE_MS, readStoreFile, withFileLock } from '../storeFile';

function scratch(context: { after(fn: () => void): void }): string {
  const dir = mkdtempSync(join(tmpdir(), 'ghcp-store-file-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('storeFile: concurrent read-modify-write cycles under the lock lose no update', async (context) => {
  const file = join(scratch(context), 'counter.json');
  writeFileSync(file, '0');
  const bump = () =>
    withFileLock(file, async () => {
      const current = Number(readFileSync(file, 'utf8'));
      await new Promise((resolve) => setTimeout(resolve, 5));
      writeFileSync(file, String(current + 1));
    });
  await Promise.all(Array.from({ length: 20 }, () => bump()));
  assert.equal(readFileSync(file, 'utf8'), '20');
});

test('storeFile: a lock left by a crashed writer is reclaimed once it is stale', async (context) => {
  const file = join(scratch(context), 'sessions.json');
  const lock = `${file}.lock`;
  writeFileSync(lock, '999999');
  const old = new Date(Date.now() - LOCK_STALE_MS - 60_000);
  utimesSync(lock, old, old);
  assert.equal(await withFileLock(file, async () => 'acquired'), 'acquired');
});

test('storeFile: a held lock reports the store busy instead of waiting indefinitely', async (context) => {
  const file = join(scratch(context), 'sessions.json');
  const lock = `${file}.lock`;
  writeFileSync(lock, String(process.pid));
  await assert.rejects(
    withFileLock(file, async () => 'never', { waitMs: 100 }),
    /busy/,
  );
  unlinkSync(lock);
});

test('storeFile: readStoreFile tells a missing, an unreadable and a readable store apart', async (context) => {
  const file = join(scratch(context), 'sessions.json');
  assert.equal((await readStoreFile(file)).status, 'missing');
  writeFileSync(file, 'not a store');
  const unreadable = await readStoreFile(file);
  assert.equal(unreadable.status, 'unreadable');
  writeFileSync(file, JSON.stringify({ version: 2, sessions: [], lastUpdated: 0 }));
  const readable = await readStoreFile(file);
  assert.equal(readable.status, 'ok');
  assert.equal(readable.status === 'ok' && readable.db.sessions.length, 0);
});
