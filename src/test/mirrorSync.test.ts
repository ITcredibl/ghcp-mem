import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InMemoryMemento } from './__mocks__/vscode';
import { ContextStore } from '../contextStore';
import { CompressedSession } from '../types';

function session(id: string, overrides: Partial<CompressedSession> = {}): CompressedSession {
  return {
    id,
    workspaceId: 'ws1',
    workspaceName: 'ws',
    startTime: Date.now() - 1_000,
    endTime: Date.now(),
    summary: `summary ${id}`,
    observationType: 'refactor',
    keyFiles: ['a.ts'],
    keyTopics: ['refactor'],
    decisions: [],
    problemsSolved: [],
    rawEventCount: 1,
    userTags: [],
    redactionCount: 0,
    ...overrides,
  };
}

function windowOn(file: string): ContextStore {
  return new ContextStore(new InMemoryMemento() as never, undefined, undefined, file);
}

function onDisk(file: string): {
  sessions: { id: string; lifecycle?: string }[];
  tombstones?: { id: string }[];
} {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function scratch(context: { after(fn: () => void): void }): { dir: string; file: string } {
  const dir = mkdtempSync(join(tmpdir(), 'ghcp-mirror-sync-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  return { dir, file: join(dir, 'sessions.json') };
}

test('mirror sync: a session another writer stored is adopted when this window pulls', async (context) => {
  const { file } = scratch(context);
  writeFileSync(file, JSON.stringify({ version: 2, sessions: [session('mcp-1')], lastUpdated: 0 }));
  const window = windowOn(file);
  await window.pullExternal();
  assert.ok(window.getAllSessions().some((s) => s.id === 'mcp-1'));
});

test('mirror sync: a deletion in one window removes the session in another and never brings it back', async (context) => {
  const { file } = scratch(context);
  const a = windowOn(file);
  const b = windowOn(file);
  await a.addSession(session('shared'));
  await a.flushDiskNow();
  await b.pullExternal();
  assert.ok(b.getAllSessions().some((s) => s.id === 'shared'));
  await a.deleteSession('shared');
  await a.flushDiskNow();
  await b.pullExternal();
  assert.equal(
    b.getAllSessions().some((s) => s.id === 'shared'),
    false,
  );
  await b.addSession(session('b-own'));
  await b.flushDiskNow();
  const stored = onDisk(file);
  assert.deepEqual(
    stored.sessions.map((s) => s.id),
    ['b-own'],
  );
  assert.ok(stored.tombstones?.some((t) => t.id === 'shared'));
});

test('mirror sync: a stale window cannot resurrect a session another window deleted', async (context) => {
  const { file } = scratch(context);
  const a = windowOn(file);
  const stale = windowOn(file);
  await a.addSession(session('shared'));
  await a.flushDiskNow();
  await stale.pullExternal();
  await a.deleteSession('shared');
  await a.flushDiskNow();
  await stale.addSession(session('stale-own'));
  await stale.flushDiskNow();
  const stored = onDisk(file);
  assert.deepEqual(
    stored.sessions.map((s) => s.id),
    ['stale-own'],
  );
  assert.equal(
    stale.getAllSessions().some((s) => s.id === 'shared'),
    false,
  );
});

test('mirror sync: clearing removes sessions that only another writer had stored', async (context) => {
  const { file } = scratch(context);
  writeFileSync(
    file,
    JSON.stringify({ version: 2, sessions: [session('mcp-only')], lastUpdated: 0 }),
  );
  const window = windowOn(file);
  await window.clear();
  await window.flushDiskNow();
  const stored = onDisk(file);
  assert.deepEqual(stored.sessions, []);
  assert.ok(stored.tombstones?.some((t) => t.id === 'mcp-only'));
});

test('mirror sync: an unreadable shared store is kept in backups before it is replaced', async (context) => {
  const { dir, file } = scratch(context);
  writeFileSync(file, 'encrypted under another key');
  const window = windowOn(file);
  await window.addSession(session('fresh'));
  await window.flushDiskNow();
  const backups = readdirSync(join(dir, 'backups'));
  assert.equal(backups.length, 1);
  assert.equal(
    readFileSync(join(dir, 'backups', backups[0]), 'utf8'),
    'encrypted under another key',
  );
  assert.deepEqual(
    onDisk(file).sessions.map((s) => s.id),
    ['fresh'],
  );
});

test('mirror sync: two windows writing at the same time keep both sessions', async (context) => {
  const { file } = scratch(context);
  const a = windowOn(file);
  const b = windowOn(file);
  await Promise.all([a.addSession(session('from-a')), b.addSession(session('from-b'))]);
  await Promise.all([a.flushDiskNow(), b.flushDiskNow()]);
  await a.pullExternal();
  assert.deepEqual(
    onDisk(file)
      .sessions.map((s) => s.id)
      .sort(),
    ['from-a', 'from-b'],
  );
  assert.equal(a.getAllSessions().length, 2);
});

test('mirror sync: a lifecycle decision made outside the extension is adopted', async (context) => {
  const { file } = scratch(context);
  const window = windowOn(file);
  await window.addSession(session('decided'));
  await window.flushDiskNow();
  const mcpDecision = session('decided', { lifecycle: 'merged', lifecycleAt: Date.now() + 60_000 });
  writeFileSync(file, JSON.stringify({ version: 2, sessions: [mcpDecision], lastUpdated: 0 }));
  await window.pullExternal();
  const adopted = window.getAllSessions().find((s) => s.id === 'decided');
  assert.equal(adopted?.lifecycle, 'merged');
});
