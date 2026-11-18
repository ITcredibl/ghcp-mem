import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CompressedSession, ContextDatabase, MemoryOutcome } from '../types';
import { MAX_TOMBSTONES, forgetTombstones, mergeInto, recordTombstones } from '../storeMerge';

function session(id: string, overrides: Partial<CompressedSession> = {}): CompressedSession {
  return {
    id,
    workspaceId: 'ws',
    workspaceName: 'ws',
    startTime: 1_000,
    endTime: 2_000,
    summary: `summary ${id}`,
    observationType: 'refactor',
    keyFiles: [],
    keyTopics: [],
    decisions: [],
    problemsSolved: [],
    rawEventCount: 1,
    userTags: [],
    redactionCount: 0,
    ...overrides,
  };
}

function store(
  sessions: CompressedSession[],
  extra: Partial<ContextDatabase> = {},
): ContextDatabase {
  return { version: 2, sessions, lastUpdated: 0, ...extra };
}

function outcome(observedAt: number, status: MemoryOutcome['status'] = 'improved'): MemoryOutcome {
  return { status, observedAt, observations: [] };
}

test('storeMerge: adopts another writer’s sessions, and merging the same state again changes nothing', () => {
  const local = store([session('a')]);
  const external = store([session('a'), session('b')]);
  const first = mergeInto(local, external);
  assert.deepEqual(
    first.added.map((s) => s.id),
    ['b'],
  );
  assert.equal(first.changed, true);
  assert.equal(mergeInto(local, external).changed, false);
  assert.deepEqual(local.sessions.map((s) => s.id).sort(), ['a', 'b']);
});

test('storeMerge: a deletion removes the session everywhere, and a stale copy cannot bring it back', () => {
  const local = store([session('a'), session('b')]);
  const report = mergeInto(
    local,
    store([session('a')], { tombstones: [{ id: 'b', deletedAt: 5_000 }] }),
  );
  assert.deepEqual(
    report.removed.map((s) => s.id),
    ['b'],
  );
  assert.deepEqual(
    local.sessions.map((s) => s.id),
    ['a'],
  );
  mergeInto(local, store([session('a'), session('b')]));
  assert.deepEqual(
    local.sessions.map((s) => s.id),
    ['a'],
  );
  assert.deepEqual(
    local.tombstones?.map((t) => t.id),
    ['b'],
  );
});

test('storeMerge: the later lifecycle decision wins, whichever writer made it', () => {
  const local = store([session('a', { lifecycle: 'merged', lifecycleAt: 3_000 })]);
  mergeInto(local, store([session('a', { lifecycle: 'reverted', lifecycleAt: 2_000 })]));
  assert.equal(local.sessions[0].lifecycle, 'merged');
  mergeInto(local, store([session('a', { lifecycle: 'deprecated', lifecycleAt: 4_000 })]));
  assert.equal(local.sessions[0].lifecycle, 'deprecated');
  assert.equal(local.sessions[0].lifecycleAt, 4_000);
});

test('storeMerge: outcomes union by identity and the most recent twenty are kept', () => {
  const local = store([session('a', { outcomes: [outcome(1), outcome(2)] })]);
  mergeInto(local, store([session('a', { outcomes: [outcome(2), outcome(3)] })]));
  assert.deepEqual(
    local.sessions[0].outcomes?.map((o) => o.observedAt),
    [1, 2, 3],
  );
  mergeInto(
    local,
    store([session('a', { outcomes: Array.from({ length: 30 }, (_, i) => outcome(100 + i)) })]),
  );
  assert.equal(local.sessions[0].outcomes?.length, 20);
  assert.equal(local.sessions[0].outcomes?.at(-1)?.observedAt, 129);
});

test('storeMerge: tombstones are capped and the newest are kept', () => {
  const db = store([]);
  db.tombstones = Array.from({ length: MAX_TOMBSTONES }, (_, i) => ({
    id: `old-${i}`,
    deletedAt: i,
  }));
  recordTombstones(db, ['newest'], MAX_TOMBSTONES + 1);
  assert.equal(db.tombstones?.length, MAX_TOMBSTONES);
  assert.equal(
    db.tombstones?.some((t) => t.id === 'old-0'),
    false,
  );
  assert.equal(
    db.tombstones?.some((t) => t.id === 'newest'),
    true,
  );
});

test('storeMerge: a restore forgets the deletion of an id it brings back', () => {
  const db = store([]);
  recordTombstones(db, ['restored'], 1);
  forgetTombstones(db, ['restored']);
  assert.deepEqual(db.tombstones, []);
});

test('storeMerge: observations union by id', () => {
  const observation = (id: string) => ({
    id,
    text: id,
    seedLabel: 'ci',
    capturedAt: '2026-11-15T00:00:00Z',
    redactionCount: 0,
  });
  const local = store([], { observations: [observation('o1')] });
  mergeInto(local, store([], { observations: [observation('o1'), observation('o2')] }));
  assert.deepEqual(
    local.observations?.map((o) => o.id),
    ['o1', 'o2'],
  );
});

test('storeMerge: malformed entries from another writer are skipped rather than failing the merge', () => {
  const local = store([session('a')]);
  const external = store([null as unknown as CompressedSession, session('b')], {
    tombstones: [
      { id: '', deletedAt: 1 },
      { id: 'x', deletedAt: Number.NaN },
    ],
  });
  const report = mergeInto(local, external);
  assert.deepEqual(
    report.added.map((s) => s.id),
    ['b'],
  );
  assert.equal(local.tombstones, undefined);
});
