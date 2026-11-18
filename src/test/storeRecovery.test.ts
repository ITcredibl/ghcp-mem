import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryMemento, setGhcpMemSettings, workspace } from './__mocks__/vscode';
import { ContextStore } from '../contextStore';
import { CompressedSession, computeContentHash } from '../types';

const SHARED = '11111111-1111-4111-8111-111111111111';
const OLD = '22222222-2222-4222-8222-222222222222';
const DELETED = '33333333-3333-4333-8333-333333333333';
const DAY_MS = 24 * 60 * 60 * 1000;

function session(id: string, overrides: Partial<CompressedSession> = {}): CompressedSession {
  const summary = `memory ${id}`;
  const keyFiles = ['a.ts'];
  const keyTopics = ['topic'];
  const decisions: string[] = [];
  const problemsSolved: string[] = [];
  return {
    id,
    workspaceId: 'ws://repo',
    workspaceName: 'repo',
    startTime: Date.now() - 1_000,
    endTime: Date.now(),
    summary,
    observationType: 'feature',
    keyFiles,
    keyTopics,
    decisions,
    problemsSolved,
    rawEventCount: 1,
    userTags: [],
    redactionCount: 0,
    contentHash: computeContentHash({ summary, keyFiles, keyTopics, decisions, problemsSolved }),
    ...overrides,
  };
}

function freshStore(): ContextStore {
  return new ContextStore(new InMemoryMemento() as any);
}

test('restoring a backup tombstones what it replaces, and a deleted memory returns only if the backup holds it', async () => {
  const store = freshStore();
  await store.addSession(session(SHARED));
  await store.addSession(session(OLD));
  await store.addSession(session(DELETED));
  await store.deleteSession(DELETED);
  const backup = JSON.stringify({
    version: 2,
    sessions: [session(SHARED), session(DELETED)],
    lastUpdated: 1,
  });
  const original = workspace.fs.readFile;
  workspace.fs.readFile = async () => new TextEncoder().encode(backup);
  try {
    assert.equal(await store.restoreFromBackup({ fsPath: '/backup.json' } as any), 2);
  } finally {
    workspace.fs.readFile = original;
  }
  assert.deepEqual(
    store
      .getAllSessions()
      .map((s) => s.id)
      .sort(),
    [SHARED, DELETED].sort(),
  );
  assert.deepEqual(
    store.getTombstones().map((t) => t.id),
    [OLD],
  );
});

test('replacing the store from an export tombstones what it replaces and never lets a merge revive a deletion', async () => {
  const store = freshStore();
  await store.addSession(session(SHARED));
  await store.addSession(session(OLD));
  const replacement = JSON.stringify({ version: 2, sessions: [session(DELETED)], lastUpdated: 1 });
  assert.equal((await store.importFromJson(replacement, false)).imported, 1);
  assert.deepEqual(
    store.getAllSessions().map((s) => s.id),
    [DELETED],
  );
  assert.deepEqual(
    store
      .getTombstones()
      .map((t) => t.id)
      .sort(),
    [OLD, SHARED].sort(),
  );

  await store.deleteSession(DELETED);
  const stale = JSON.stringify({
    version: 2,
    sessions: [session(DELETED), session(SHARED)],
    lastUpdated: 1,
  });
  assert.equal((await store.importFromJson(stale, true)).imported, 0);
  assert.deepEqual(store.getAllSessions(), []);
});

test('clearing the workspace tombstones only that workspace', async () => {
  const folders = workspace.workspaceFolders;
  workspace.workspaceFolders = [{ uri: { toString: () => 'ws://repo' }, name: 'repo' }];
  try {
    const store = freshStore();
    await store.addSession(session(SHARED, { workspaceId: 'ws://repo' }));
    await store.addSession(session(OLD, { workspaceId: 'ws://other' }));
    assert.equal(await store.clearWorkspace(), 1);
    assert.deepEqual(
      store.getAllSessions().map((s) => s.id),
      [OLD],
    );
    assert.deepEqual(
      store.getTombstones().map((t) => t.id),
      [SHARED],
    );
  } finally {
    workspace.workspaceFolders = folders;
  }
});

test('retention removes memories past the window and tombstones them', async () => {
  const restore = setGhcpMemSettings({ retentionDays: 30 });
  try {
    const store = freshStore();
    const aged = Date.now() - 90 * DAY_MS;
    await store.addSession(session(OLD, { startTime: aged, endTime: aged }));
    await store.addSession(session(SHARED));
    await store.enforceRetention();
    assert.deepEqual(
      store.getAllSessions().map((s) => s.id),
      [SHARED],
    );
    assert.deepEqual(
      store.getTombstones().map((t) => t.id),
      [OLD],
    );
  } finally {
    restore();
  }
});
