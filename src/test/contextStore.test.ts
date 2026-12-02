import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryMemento } from './__mocks__/vscode';
import { ContextStore } from '../contextStore';
import { CompressedSession, computeContentHash } from '../types';
import { aggregateTokenSavings, estimateSessionTokenSavings } from '../savings';

function makeSession(overrides: Partial<CompressedSession> = {}): CompressedSession {
  const summary = overrides.summary ?? 'sess summary';
  const keyFiles = overrides.keyFiles ?? ['a.ts'];
  const keyTopics = overrides.keyTopics ?? ['refactor'];
  const decisions = overrides.decisions ?? [];
  const problemsSolved = overrides.problemsSolved ?? [];
  const base: CompressedSession = {
    id: overrides.id ?? Math.random().toString(36).slice(2),
    workspaceId: overrides.workspaceId ?? 'ws1',
    workspaceName: overrides.workspaceName ?? 'ws',
    startTime: overrides.startTime ?? Date.now() - 1000,
    endTime: overrides.endTime ?? Date.now(),
    summary,
    observationType: overrides.observationType ?? 'refactor',
    keyFiles,
    keyTopics,
    decisions,
    problemsSolved,
    rawEventCount: overrides.rawEventCount ?? 10,
    userTags: overrides.userTags ?? [],
    redactionCount: overrides.redactionCount ?? 0,
    contentHash:
      overrides.contentHash ??
      computeContentHash({ summary, keyFiles, keyTopics, decisions, problemsSolved }),
  };
  return base;
}

test('ContextStore — addSession stores a new session', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  await store.addSession(makeSession({ summary: 'first' }));
  assert.equal(store.getAllSessions().length, 1);
});

test('ContextStore — disk mirror coalesces a burst into one write, flush forces it', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  let writes = 0;
  // Replace the real ~/.ghcp-mem mirror with a counter so the test never
  // touches the developer's home directory and can observe coalescing.
  (store as any).syncToDisk = async () => {
    writes += 1;
  };
  // A burst of three writes should schedule the debounce but not fire it yet.
  await store.addSession(makeSession({ summary: 'burst a' }));
  await store.addSession(makeSession({ summary: 'burst b' }));
  await store.addSession(makeSession({ summary: 'burst c' }));
  assert.equal(writes, 0, 'debounced mirror must not fire synchronously');
  // Forcing the pending mirror collapses the burst into a single write.
  await store.flushDiskNow();
  assert.equal(writes, 1, 'burst of three persists must coalesce to one disk write');
  // A subsequent change + flush writes exactly once more.
  await store.addSession(makeSession({ summary: 'burst d' }));
  await store.flushDiskNow();
  assert.equal(writes, 2);
});

test('ContextStore — optional reranker reorders the fused top-K, absent by default', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  await store.addSession(
    makeSession({ id: 'r1', summary: 'alpha token match here', keyTopics: ['topic-one'] }),
  );
  await store.addSession(
    makeSession({ id: 'r2', summary: 'alpha token match here too', keyTopics: ['topic-two'] }),
  );
  await store.addSession(
    makeSession({ id: 'r3', summary: 'alpha token match again', keyTopics: ['topic-three'] }),
  );

  // No reranker wired: retrieval stays on the offline fusion baseline.
  assert.equal(store.hasReranker(), false);
  const baseline = await store.searchWithEmbedding('alpha', {}, 3);
  assert.equal(baseline.length, 3);

  // Wire a reranker that forces r3 to the front regardless of fusion order.
  store.setReranker(async (_q, cands) => {
    const ids = cands.map((c) => c.id);
    return ['r3', ...ids.filter((id) => id !== 'r3')];
  });
  assert.equal(store.hasReranker(), true);
  const reranked = await store.searchWithEmbedding('alpha', {}, 3);
  assert.equal(reranked[0].id, 'r3', 'reranker should promote r3 to the top');
  assert.equal(reranked.length, 3);
});

test('ContextStore — reranker that throws falls back to fusion order', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  await store.addSession(
    makeSession({ id: 'f1', summary: 'gamma match one', keyTopics: ['g-one'] }),
  );
  await store.addSession(
    makeSession({ id: 'f2', summary: 'gamma match two', keyTopics: ['g-two'] }),
  );
  const baseline = await store.searchWithEmbedding('gamma', {}, 2);

  store.setReranker(async () => {
    throw new Error('reranker unavailable');
  });
  const afterThrow = await store.searchWithEmbedding('gamma', {}, 2);
  assert.deepEqual(
    afterThrow.map((s) => s.id),
    baseline.map((s) => s.id),
    'a throwing reranker must not change or drop results',
  );
});

test('ContextStore — dedup on identical contentHash', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  const s1 = makeSession({ summary: 'same payload' });
  const s2 = makeSession({ summary: 'same payload', id: 'different-id' });
  await store.addSession(s1);
  await store.addSession(s2);
  // Dedup: both have same contentHash => only one stored
  assert.equal(store.getAllSessions().length, 1);
});

test('ContextStore — two sessions with different summaries coexist', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  await store.addSession(makeSession({ summary: 'alpha' }));
  await store.addSession(makeSession({ summary: 'beta' }));
  assert.equal(store.getAllSessions().length, 2);
});

test('ContextStore — search returns relevant sessions', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  await store.addSession(makeSession({ summary: 'auth refactor', keyTopics: ['authentication'] }));
  await store.addSession(makeSession({ summary: 'ui tweaks', keyTopics: ['colors'] }));
  const hits = store.search('authentication', {}, 10);
  assert.ok(hits.length >= 1);
  assert.match(hits[0].summary, /auth/);
});

test('ContextStore — search filter by type', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  await store.addSession(
    makeSession({ summary: 'fix one', observationType: 'bugfix', keyTopics: ['x'] }),
  );
  await store.addSession(
    makeSession({ summary: 'add one', observationType: 'feature', keyTopics: ['y'] }),
  );
  const bugHits = store.search('', { type: 'bugfix' }, 10);
  assert.equal(
    bugHits.every((s) => s.observationType === 'bugfix'),
    true,
  );
});

test('ContextStore — RRF prefers recent+matching over old-only', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  const oldTs = Date.now() - 30 * 24 * 60 * 60 * 1000;
  const newTs = Date.now();
  await store.addSession(
    makeSession({
      id: 'old',
      summary: 'rate limiter logic',
      keyTopics: ['rate'],
      startTime: oldTs,
      endTime: oldTs,
    }),
  );
  await store.addSession(
    makeSession({
      id: 'new',
      summary: 'rate limiter logic',
      keyTopics: ['rate'],
      startTime: newTs,
      endTime: newTs,
      keyFiles: ['x.ts'],
    }),
  );
  const hits = store.search('rate', {}, 5);
  assert.equal(hits[0].id, 'new');
});

test('ContextStore — getStartupCandidates prefers sessions with decisions over plain ones at same recency', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  const now = Date.now();
  // Two equally-recent sessions; one has decisions, one is plain.
  await store.addSession(
    makeSession({
      id: '11111111-1111-4111-8111-111111111111',
      summary: 'plain session',
      startTime: now,
      endTime: now,
      decisions: [],
      problemsSolved: [],
      userTags: [],
    }),
  );
  await store.addSession(
    makeSession({
      id: '22222222-2222-4222-8222-222222222222',
      summary: 'session with decisions',
      startTime: now,
      endTime: now,
      decisions: ['picked X over Y'],
      problemsSolved: [],
    }),
  );
  const picks = store.getStartupCandidates(1);
  assert.equal(picks.length, 1);
  assert.match(picks[0].summary, /decisions/);
});

test('ContextStore — delegated reads (startup brief, visibleIds) never carry agent-private memories', async () => {
  const store = new ContextStore(new InMemoryMemento() as any);
  const sharedId = '44444444-4444-4444-8444-444444444444';
  const privateId = '55555555-5555-4555-8555-555555555555';
  await store.addSession(makeSession({ id: sharedId, summary: 'shared authentication rule' }));
  await store.addSession({
    ...makeSession({ id: privateId, summary: 'private authentication notes' }),
    scopeLevel: 'agent' as const,
    author: 'agent:other',
  });

  assert.deepEqual(
    store.getStartupCandidates(10).map((s) => s.id),
    [sharedId],
  );
  assert.deepEqual(
    store.delegatedView().sessions.map((s) => s.id),
    [sharedId],
  );
  assert.deepEqual(
    (
      await store.searchWithEmbedding('authentication', { visibleIds: new Set([sharedId]) }, 10)
    ).map((s) => s.id),
    [sharedId],
  );
  assert.equal((await store.searchWithEmbedding('authentication', {}, 10)).length, 2);

  store.setOrgPolicyError('malformed policy');
  assert.deepEqual(store.getStartupCandidates(10), []);
  assert.deepEqual(store.delegatedView(), { sessions: [], lessons: [] });
});

test('ContextStore — getStartupCandidates lets a pinned older session beat a recent unknown-type one', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  const now = Date.now();
  const oldTs = now - 3 * 86_400_000; // 3 days old — recency still > 0
  // Pinned, 3 days old. Should score ~10 (tag) + recency(~6) ≈ 16.
  await store.addSession(
    makeSession({
      id: '33333333-3333-4333-8333-333333333333',
      summary: 'pinned older',
      startTime: oldTs,
      endTime: oldTs,
      observationType: 'feature',
      userTags: ['pin'],
    }),
  );
  // Recent but unknown-type with no metadata. Recency ~10, importance 0 = ~10.
  await store.addSession(
    makeSession({
      id: '44444444-4444-4444-8444-444444444444',
      summary: 'recent empty',
      startTime: now,
      endTime: now,
      observationType: 'unknown',
      userTags: [],
      decisions: [],
      problemsSolved: [],
    }),
  );
  const picks = store.getStartupCandidates(1);
  assert.equal(picks.length, 1);
  assert.match(picks[0].summary, /pinned/);
});

test('ContextStore — getStartupCandidates returns oldest-first chronological order', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  const t0 = Date.now() - 2 * 86_400_000;
  const t1 = Date.now() - 1 * 86_400_000;
  const t2 = Date.now();
  await store.addSession(
    makeSession({
      id: '55555555-5555-4555-8555-555555555555',
      summary: 'middle',
      startTime: t1,
      endTime: t1,
      decisions: ['d'],
    }),
  );
  await store.addSession(
    makeSession({
      id: '66666666-6666-4666-8666-666666666666',
      summary: 'newest',
      startTime: t2,
      endTime: t2,
      decisions: ['d'],
    }),
  );
  await store.addSession(
    makeSession({
      id: '77777777-7777-4777-8777-777777777777',
      summary: 'oldest',
      startTime: t0,
      endTime: t0,
      decisions: ['d'],
    }),
  );
  const picks = store.getStartupCandidates(3);
  assert.equal(picks.length, 3);
  assert.equal(picks[0].summary, 'oldest');
  assert.equal(picks[1].summary, 'middle');
  assert.equal(picks[2].summary, 'newest');
});

test('ContextStore — getStartupCandidates returns [] when no sessions', () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  assert.deepEqual(store.getStartupCandidates(3), []);
});

test('ContextStore — getStartupCandidates unions in sessions tagged with a global tag regardless of scope', async () => {
  // Force scope=repo with a concrete repoScope id so the cross-repo leak path
  // is exercised. The global-tagged session must still appear.
  const vscodeMock = require('./__mocks__/vscode');
  const origGet = vscodeMock.workspace.getConfiguration;
  const origFolders = vscodeMock.workspace.workspaceFolders;
  vscodeMock.workspace.getConfiguration = () => ({
    get: <T>(key: string, dflt?: T): T => {
      if (key === 'scope') return 'repo' as unknown as T;
      if (key === 'globalTags') return ['global'] as unknown as T;
      return dflt as T;
    },
  });
  // Pretend a workspace is open so getRepoScopeSync produces a real (non-sentinel)
  // id and the legacy-workspaceId fallback in getRepoSessions activates.
  const wsUri = 'file:///fake/workspace/current';
  vscodeMock.workspace.workspaceFolders = [{ uri: { toString: () => wsUri }, name: 'current' }];
  // Bust the repoScope cache so it re-derives from the new workspaceFolders.
  const { _clearRepoScopeCache } = require('../repoScope');
  _clearRepoScopeCache();
  try {
    const mem = new InMemoryMemento() as any;
    const store = new ContextStore(mem);
    const now = Date.now();
    // In-scope session (matches the legacy fallback via workspaceId).
    await store.addSession(
      makeSession({
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        summary: 'in-scope work',
        workspaceId: wsUri,
        startTime: now,
        endTime: now,
        decisions: ['d'],
      }),
    );
    // Out-of-scope (different repo) but tagged 'global' — must surface anyway.
    await store.addSession(
      makeSession({
        id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        summary: 'org coding standards',
        workspaceId: 'someOtherWorkspace',
        repoScope: 'someOtherRepoScopeId',
        startTime: now - 1000,
        endTime: now - 1000,
        userTags: ['global'],
        decisions: ['use camelCase'],
      }),
    );
    // Out-of-scope and not global — must be excluded.
    await store.addSession(
      makeSession({
        id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        summary: 'unrelated other-project work',
        workspaceId: 'someOtherWorkspace',
        repoScope: 'someOtherRepoScopeId',
        startTime: now - 2000,
        endTime: now - 2000,
        decisions: ['d'],
      }),
    );
    const picks = store.getStartupCandidates(10);
    const summaries = picks.map((s) => s.summary).sort();
    assert.deepEqual(summaries, ['in-scope work', 'org coding standards']);
  } finally {
    vscodeMock.workspace.getConfiguration = origGet;
    vscodeMock.workspace.workspaceFolders = origFolders;
    _clearRepoScopeCache();
  }
});

test('ContextStore — enforceSizeCap evicts oldest until under cap', async () => {
  const mem = new InMemoryMemento() as any;
  // Force a tiny cap via getConfiguration mock.
  const vscode = require('./__mocks__/vscode');
  const origGet = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = (section?: string) => {
    const real = origGet.call(vscode.workspace, section);
    return {
      get: (k: string, d?: unknown) =>
        k === 'maxStoreSizeMB' ? 0.001 : real.get ? real.get(k, d) : d,
    };
  };
  try {
    const store = new ContextStore(mem);
    // Stuff a fat summary into each session to grow the JSON over 1 KB quickly.
    // Distinct content per session so the content-hash dedup path doesn't collapse them.
    for (let i = 0; i < 10; i++) {
      await store.addSession(
        makeSession({
          id: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaa${i.toString().padStart(4, '0')}`,
          summary: `size-cap-fixture-${i}-${'x'.repeat(400)}`,
          startTime: Date.now() - (10 - i) * 1000,
          endTime: Date.now() - (10 - i) * 1000 + 50,
        }),
      );
    }
    // Should have been culled to far fewer than 10.
    assert.ok(store.getAllSessions().length < 10, 'size cap evicted some sessions');
    assert.ok(store.getAllSessions().length >= 1, 'always keeps at least one session');
  } finally {
    vscode.workspace.getConfiguration = origGet;
  }
});

test('ContextStore — size-cap eviction and clear leave tombstones for the shared store', async () => {
  const mem = new InMemoryMemento() as any;
  const vscode = require('./__mocks__/vscode');
  const origGet = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = (section?: string) => {
    const real = origGet.call(vscode.workspace, section);
    return {
      get: (k: string, d?: unknown) =>
        k === 'maxStoreSizeMB' ? 0.001 : real.get ? real.get(k, d) : d,
    };
  };
  try {
    const store = new ContextStore(mem);
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const id = `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb${i.toString().padStart(4, '0')}`;
      ids.push(id);
      await store.addSession(
        makeSession({
          id,
          summary: `tombstone-fixture-${i}-${'y'.repeat(400)}`,
          startTime: Date.now() - (10 - i) * 1000,
          endTime: Date.now() - (10 - i) * 1000 + 50,
        }),
      );
    }
    const live = new Set(store.getAllSessions().map((s) => s.id));
    const evicted = ids.filter((id) => !live.has(id));
    assert.ok(evicted.length > 0, 'the cap evicted at least one session');
    assert.deepEqual(
      store
        .getTombstones()
        .map((t) => t.id)
        .sort(),
      evicted.sort(),
    );

    await store.clear();
    assert.deepEqual(new Set(store.getTombstones().map((t) => t.id)), new Set(ids));
  } finally {
    vscode.workspace.getConfiguration = origGet;
  }
});

test('ContextStore — enforceSizeCap is a no-op when cap is 0', async () => {
  const mem = new InMemoryMemento() as any;
  const vscode = require('./__mocks__/vscode');
  const origGet = vscode.workspace.getConfiguration;
  vscode.workspace.getConfiguration = (section?: string) => {
    const real = origGet.call(vscode.workspace, section);
    return {
      get: (k: string, d?: unknown) => (k === 'maxStoreSizeMB' ? 0 : real.get ? real.get(k, d) : d),
    };
  };
  try {
    const store = new ContextStore(mem);
    for (let i = 0; i < 5; i++) {
      await store.addSession(
        makeSession({
          id: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbb${i.toString().padStart(4, '0')}`,
          summary: `no-op-fixture-${i}`,
        }),
      );
    }
    assert.equal(store.enforceSizeCap(), 0);
    assert.equal(store.getAllSessions().length, 5);
  } finally {
    vscode.workspace.getConfiguration = origGet;
  }
});

test('ContextStore — getStats includes today sessions and token-savings estimate', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  const now = Date.now();
  await store.addSession(
    makeSession({
      id: '99999999-9999-4999-8999-999999999999',
      startTime: now - 1000,
      endTime: now,
      summary: 'short summary',
      keyFiles: ['src/a.ts', 'src/b.ts'],
      keyTopics: ['auth', 'token'],
      decisions: ['adopt strategy x'],
      problemsSolved: ['fixed import error'],
    }),
  );
  const stats = store.getStats();
  assert.equal(stats.todaySessions, 1);
  assert.ok(stats.todayEstimatedTokensSaved > 0);
});

test('ContextStore — getStats excludes non-today sessions from today metrics', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  const now = Date.now();
  const yesterday = now - 24 * 60 * 60 * 1000;
  await store.addSession(
    makeSession({
      id: 'aaaaaaaa-9999-4999-8999-999999999999',
      startTime: yesterday - 1000,
      endTime: yesterday,
      summary: 'old session',
      keyFiles: ['legacy.ts'],
      decisions: ['legacy decision'],
    }),
  );
  const stats = store.getStats();
  assert.equal(stats.todaySessions, 0);
  assert.equal(stats.todayEstimatedTokensSaved, 0);
});

test('Savings estimator — session and overall totals are calculatable', () => {
  const s1 = makeSession({
    summary: 'plan release workflow',
    keyFiles: ['.github/workflows/release.yml', 'package.json'],
    keyTopics: ['release', 'checksum', 'sbom'],
    decisions: ['verify package version against tag'],
    problemsSolved: ['signed release manifest'],
  });
  const s2 = makeSession({
    summary: 'add benchmark report',
    keyFiles: ['docs/BENCHMARKS.md', 'scripts/bench-search.js'],
    keyTopics: ['recall@5', 'MRR', 'latency'],
    decisions: ['report raw and compact tokens'],
    problemsSolved: ['public benchmark claims'],
  });
  const single = estimateSessionTokenSavings(s1);
  const total = aggregateTokenSavings([s1, s2]);
  assert.ok(single.rawTokens >= single.compactTokens);
  assert.ok(single.tokensSaved >= 0);
  assert.equal(total.sessionCount, 2);
  assert.ok(total.rawTokens >= total.compactTokens);
  assert.ok(total.tokensSaved >= single.tokensSaved);
});

// ── v1.15.0: retention ages by time-in-store, not event time ──────────────
// The bench-real harness caught seeded git-history sessions (historical
// endTimes by design) being silently culled by the startup retention pass.

test('enforceRetention: culls old live-captured sessions (no importedAt)', async () => {
  const store = new ContextStore(new InMemoryMemento() as never);
  const old = makeSession({ id: 'old-live', endTime: Date.now() - 400 * 86_400_000 });
  const fresh = makeSession({ id: 'fresh-live' });
  (store as never as { db: { sessions: CompressedSession[] } }).db.sessions.push(old, fresh);
  await store.enforceRetention();
  const ids = store.getAllSessions().map((s) => s.id);
  assert.ok(!ids.includes('old-live'), 'stale live session must be culled');
  assert.ok(ids.includes('fresh-live'));
});

test('enforceRetention: recently-imported historical session SURVIVES (importedAt wins)', async () => {
  const store = new ContextStore(new InMemoryMemento() as never);
  const seeded = makeSession({
    id: 'seeded-2yr-old',
    startTime: Date.now() - 700 * 86_400_000,
    endTime: Date.now() - 700 * 86_400_000, // commit from 2 years ago
    userTags: ['git-history', 'seeded'],
  });
  seeded.importedAt = Date.now(); // but it entered the store today
  (store as never as { db: { sessions: CompressedSession[] } }).db.sessions.push(seeded);
  await store.enforceRetention();
  assert.ok(
    store.getAllSessions().some((s) => s.id === 'seeded-2yr-old'),
    'freshly-seeded historical session must survive the retention pass',
  );
});

test('enforceRetention: seeded session whose importedAt has ALSO aged out is culled', async () => {
  const store = new ContextStore(new InMemoryMemento() as never);
  const seeded = makeSession({
    id: 'seeded-long-ago',
    endTime: Date.now() - 900 * 86_400_000,
  });
  seeded.importedAt = Date.now() - 400 * 86_400_000; // imported over a year ago too
  (store as never as { db: { sessions: CompressedSession[] } }).db.sessions.push(seeded);
  await store.enforceRetention();
  assert.equal(
    store.getAllSessions().some((s) => s.id === 'seeded-long-ago'),
    false,
    'retention still applies once the store-entry age exceeds the window',
  );
});

test('ContextStore — getStartupCandidates ranks a substantive older session above a fresh thin one (v1.26.0 salience)', async () => {
  const mem = new InMemoryMemento() as any;
  const store = new ContextStore(mem);
  const now = Date.now();
  const SIX_DAYS = 6 * 86_400_000;
  // Older but high-signal: strong quality and confidence from real work.
  await store.addSession({
    ...makeSession({
      id: '33333333-3333-4333-8333-333333333333',
      summary: 'migrated auth storage to envelope encryption with key rotation',
      startTime: now - SIX_DAYS,
      endTime: now - SIX_DAYS,
    }),
    qualityScore: 0.9,
    confidence: 0.9,
  });
  // Fresh but thin: this morning's near-empty chore.
  await store.addSession({
    ...makeSession({
      id: '44444444-4444-4444-8444-444444444444',
      summary: 'brief git state check with no further edits recorded in the session',
      observationType: 'chore',
      rawEventCount: 3,
      startTime: now,
      endTime: now,
    }),
    qualityScore: 0.2,
    confidence: 0.45,
  });
  const picks = store.getStartupCandidates(1);
  assert.equal(picks.length, 1);
  assert.equal(
    picks[0].id,
    '33333333-3333-4333-8333-333333333333',
    'salience must outrank recency for a thin fresh session',
  );
});
