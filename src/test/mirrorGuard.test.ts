import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { preserveUnmergeableMirror } from '../mirrorGuard';

test('mirrorGuard: unreadable shared-store contents are kept verbatim before replacement', async (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'ghcp-mirror-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const backups = join(dir, 'backups');
  const preserved = await preserveUnmergeableMirror(
    '{"encrypted":"under another key"}',
    backups,
    Date.UTC(2026, 10, 15),
  );
  assert.equal(readFileSync(preserved, 'utf8'), '{"encrypted":"under another key"}');
  assert.equal(readdirSync(backups).length, 1);
});

test('mirrorGuard: at most ten preserved copies are kept', async (context) => {
  const dir = mkdtempSync(join(tmpdir(), 'ghcp-mirror-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const backups = join(dir, 'backups');
  for (let i = 0; i < 12; i++) {
    await preserveUnmergeableMirror(`{"n":${i}}`, backups, Date.UTC(2026, 10, 15, 0, 0, i));
  }
  assert.equal(readdirSync(backups).filter((name) => name.startsWith('external-')).length, 10);
});
