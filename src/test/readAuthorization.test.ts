import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  accessibleSessions,
  assertWriteAllowed,
  delegatedView,
  readerFromEnv,
  readView,
  ReadContext,
  resolveAccessibleSession,
  resolveScope,
} from '../readAuthorization';
import { defaultPolicy, parsePolicy } from '../orgPolicy';
import { Lesson } from '../lessons';
import { CompressedSession, ContextDatabase } from '../types';

function session(overrides: Partial<CompressedSession>): CompressedSession {
  return {
    id: 'session',
    workspaceId: 'ws',
    workspaceName: 'ws',
    startTime: 1,
    endTime: 2,
    summary: 'summary',
    observationType: 'feature',
    keyFiles: [],
    keyTopics: [],
    decisions: [],
    problemsSolved: [],
    rawEventCount: 0,
    userTags: [],
    redactionCount: 0,
    repoScope: 'repo-a',
    ...overrides,
  };
}

function lesson(id: string, sources: string[]): Lesson {
  return {
    id,
    kind: 'semantic',
    text: `lesson ${id}`,
    scope: 'repo-a',
    tags: [],
    sources,
    supportCount: sources.length,
    confidence: 0.9,
    createdAt: 1,
    updatedAt: 1,
  };
}

function repoContext(overrides: Partial<ReadContext> = {}): ReadContext {
  return { mode: 'repo', repoScope: 'repo-a', policy: defaultPolicy(), ...overrides };
}

test('resolveScope: explicit scope, then cross-repo opt-in, then derived, else an explained none', () => {
  assert.deepEqual(resolveScope({ GHCP_MEM_REPO_SCOPE: ' acme ' }, 'derived'), {
    mode: 'repo',
    repoScope: 'acme',
  });
  assert.deepEqual(resolveScope({ GHCP_MEM_ALLOW_CROSS_REPO: 'true' }, 'derived'), {
    mode: 'cross-repo',
  });
  assert.deepEqual(resolveScope({}, 'derived'), { mode: 'repo', repoScope: 'derived' });
  const unresolved = resolveScope({}, undefined);
  assert.equal(unresolved.mode, 'none');
  assert.match(unresolved.notice ?? '', /GHCP_MEM_ALLOW_CROSS_REPO/);
});

test('readerFromEnv: only well-formed attributed identities are accepted', () => {
  assert.equal(readerFromEnv('agent:reviewer'), 'agent:reviewer');
  assert.equal(readerFromEnv('not an identity'), undefined);
  assert.equal(readerFromEnv(undefined), undefined);
});

test('readView: other agents private memories and other repositories stay hidden', () => {
  const db: ContextDatabase = {
    version: 2,
    lastUpdated: 0,
    sessions: [
      session({ id: 'mine', scopeLevel: 'agent', author: 'agent:reviewer' }),
      session({ id: 'theirs', scopeLevel: 'agent', author: 'agent:other' }),
      session({ id: 'elsewhere', repoScope: 'repo-b' }),
      session({ id: 'shared' }),
    ],
  };
  const reader = { reader: 'agent:reviewer' };
  assert.deepEqual(
    readView(db, repoContext(reader)).sessions.map((s) => s.id),
    ['mine', 'shared'],
  );
  assert.deepEqual(
    readView(db, { ...repoContext(reader), mode: 'cross-repo' }).sessions.map((s) => s.id),
    ['mine', 'elsewhere', 'shared'],
  );
  assert.deepEqual(readView(db, { ...repoContext(reader), mode: 'none' }).sessions, []);
});

test('delegatedView: anonymous delegated readers get no agent-private or policy-hidden memories', () => {
  const db: ContextDatabase = {
    version: 2,
    lastUpdated: 0,
    sessions: [
      session({ id: 'shared' }),
      session({ id: 'theirs', scopeLevel: 'agent', author: 'agent:other' }),
      session({ id: 'team', scopeLevel: 'team' }),
      session({ id: 'withdrawn', retracted: true }),
    ],
    lessons: [lesson('from-shared', ['shared']), lesson('from-private', ['shared', 'theirs'])],
  };
  const open = delegatedView(db, defaultPolicy());
  assert.deepEqual(
    open.sessions.map((s) => s.id),
    ['shared', 'team'],
  );
  assert.deepEqual(
    open.lessons.map((l) => l.id),
    ['from-shared'],
  );

  const restricted = parsePolicy(
    JSON.stringify({ version: 1, scopes: { team: { read: ['human'] } } }),
  );
  assert.deepEqual(
    delegatedView(db, restricted).sessions.map((s) => s.id),
    ['shared'],
  );
});

test('readView: a derived lesson is withheld when any supporting memory is retracted, private or missing', () => {
  const db: ContextDatabase = {
    version: 2,
    lastUpdated: 0,
    sessions: [
      session({ id: 'public-a' }),
      session({ id: 'public-b' }),
      session({ id: 'withdrawn', retracted: true }),
      session({ id: 'private', scopeLevel: 'agent', author: 'agent:other' }),
    ],
    lessons: [
      lesson('clean', ['public-a', 'public-b']),
      lesson('retracted-source', ['public-a', 'withdrawn']),
      lesson('private-source', ['public-a', 'private']),
      lesson('missing-source', ['public-a', 'gone']),
      { ...lesson('pinned-by-hand', []), scope: 'repo-a', pinned: true },
    ],
  };
  const visible = readView(db, repoContext({ reader: 'agent:reviewer' })).lessons;
  assert.deepEqual(visible.map((l) => l.id).sort(), ['clean', 'pinned-by-hand']);
});

test('resolveAccessibleSession: unauthorized and absent ids look the same to the caller', () => {
  const sessions = [
    session({ id: 'abc-own', scopeLevel: 'agent', author: 'agent:reviewer' }),
    session({ id: 'abc-hidden', scopeLevel: 'agent', author: 'agent:other' }),
  ];
  const ctx = repoContext({ reader: 'agent:reviewer' });
  assert.equal(resolveAccessibleSession(sessions, ctx, 'abc-hidden'), undefined);
  assert.equal(resolveAccessibleSession(sessions, ctx, 'missing'), undefined);
  assert.equal(resolveAccessibleSession(sessions, ctx, 'abc')?.id, 'abc-own');
  assert.throws(
    () =>
      resolveAccessibleSession([session({ id: 'x1' }), session({ id: 'x2' })], repoContext(), 'x'),
    /Ambiguous/,
  );
  assert.throws(() => resolveAccessibleSession(sessions, ctx, '  '), /nonempty/);
  assert.deepEqual(
    accessibleSessions(sessions, ctx).map((s) => s.id),
    ['abc-own'],
  );
});

test('assertWriteAllowed: the organization write policy governs modifications too', () => {
  const policy = parsePolicy(
    JSON.stringify({ version: 1, scopes: { team: { write: ['human'] } } }),
  );
  const team = session({ id: 'team-note', scopeLevel: 'team', author: 'human:lead' });
  assert.throws(
    () => assertWriteAllowed(repoContext({ reader: 'agent:reviewer', policy }), team),
    /denied the write/,
  );
  assert.doesNotThrow(() =>
    assertWriteAllowed(repoContext({ reader: 'human:lead', policy }), team),
  );
});
