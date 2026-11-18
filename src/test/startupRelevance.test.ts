import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryMemento, setGhcpMemSettings } from './__mocks__/vscode';
import { ContextStore } from '../contextStore';
import { CompressedSession } from '../types';
import { sessionRelevance, taskTerms } from '../startupRelevance';
import { ContextProvider } from '../contextProvider';

function session(id: string, overrides: Partial<CompressedSession> = {}): CompressedSession {
  return {
    id,
    workspaceId: 'ws1',
    workspaceName: 'ws',
    startTime: Date.now() - 1_000,
    endTime: Date.now(),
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

async function withEpisodicMode<T>(mode: string, fn: () => Promise<T>): Promise<T> {
  const restore = setGhcpMemSettings({ startupEpisodicMode: mode });
  try {
    return await fn();
  } finally {
    restore();
  }
}

async function seededProvider(): Promise<ContextProvider> {
  const store = new ContextStore(new InMemoryMemento() as never);
  await store.addSession(
    session('billing', { summary: 'invoice rounding', keyFiles: ['billing/invoice.ts'] }),
  );
  await store.addSession(
    session('auth', { summary: 'token refresh', keyFiles: ['auth/token.ts'] }),
  );
  return new ContextProvider(store);
}

test('startupRelevance: generic path and branch words never define the task', () => {
  const terms = taskTerms({
    branch: 'feature/main',
    openFiles: ['src/billing/invoice.ts'],
  });
  assert.deepEqual([...terms].sort(), ['billing', 'invoice']);
});

test('startupRelevance: file matches outweigh narrative matches, and unrelated memories score zero', () => {
  const terms = new Set(['billing', 'invoice']);
  assert.equal(sessionRelevance(session('a', { keyFiles: ['billing/invoice.ts'] }), terms), 4);
  assert.equal(sessionRelevance(session('b', { summary: 'billing rounding' }), terms), 1);
  assert.equal(sessionRelevance(session('c', { summary: 'button colour' }), terms), 0);
});

test('startup context: relevant mode injects only the memories that match the current work', async () => {
  await withEpisodicMode('relevant', async () => {
    const provider = await seededProvider();
    const md = provider.buildStartupContext({ openFiles: ['src/billing/invoice.ts'] });
    assert.match(md, /invoice rounding/);
    assert.doesNotMatch(md, /token refresh/);
  });
});

test('startup context: an unrelated task injects no episodic memory', async () => {
  await withEpisodicMode('relevant', async () => {
    const provider = await seededProvider();
    assert.equal(
      provider.buildStartupContext({ branch: 'feature/colour', openFiles: ['styles/button.css'] }),
      '',
    );
  });
});

test('startup context: relevant mode without a task injects no episodic memory', async () => {
  await withEpisodicMode('relevant', async () => {
    const provider = await seededProvider();
    assert.equal(provider.buildStartupContext(), '');
  });
});

test('startup context: recent mode keeps the previous behaviour for unrelated work', async () => {
  await withEpisodicMode('recent', async () => {
    const provider = await seededProvider();
    const md = provider.buildStartupContext({ openFiles: ['styles/button.css'] });
    assert.match(md, /invoice rounding/);
    assert.match(md, /token refresh/);
  });
});

test('startup context: an invalid committed policy injects nothing, even for a matching task', async () => {
  const store = new ContextStore(new InMemoryMemento() as never);
  await store.addSession(
    session('billing', { summary: 'invoice rounding', keyFiles: ['billing/invoice.ts'] }),
  );
  store.setOrgPolicyError('version must be 1');
  const provider = new ContextProvider(store);
  await withEpisodicMode('relevant', async () => {
    assert.equal(provider.buildStartupContext({ openFiles: ['src/billing/invoice.ts'] }), '');
  });
});

test('startup context: off mode injects no episodic memory even for a matching task', async () => {
  await withEpisodicMode('off', async () => {
    const provider = await seededProvider();
    assert.equal(provider.buildStartupContext({ openFiles: ['src/billing/invoice.ts'] }), '');
  });
});
