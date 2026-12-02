import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreSessionQuality } from '../quality';
import { CompressedSession, computeContentHash } from '../types';

function makeSession(overrides: Partial<CompressedSession> = {}): CompressedSession {
  const summary = overrides.summary ?? 'sess summary';
  const keyFiles = overrides.keyFiles ?? [];
  const keyTopics = overrides.keyTopics ?? [];
  const decisions = overrides.decisions ?? [];
  const problemsSolved = overrides.problemsSolved ?? [];
  return {
    id: 'q',
    workspaceId: 'ws',
    workspaceName: 'ws',
    startTime: Date.now(),
    endTime: Date.now(),
    summary,
    observationType: overrides.observationType ?? 'unknown',
    keyFiles,
    keyTopics,
    decisions,
    problemsSolved,
    rawEventCount: overrides.rawEventCount ?? 0,
    userTags: [],
    redactionCount: 0,
    contentHash: computeContentHash({ summary, keyFiles, keyTopics, decisions, problemsSolved }),
    compressorMode: overrides.compressorMode,
    decisionEvidence: overrides.decisionEvidence,
    eventLogTruncated: overrides.eventLogTruncated,
    editedFileCount: overrides.editedFileCount,
  };
}

test('quality — passive micro-session (no edits, nothing decided) is capped below the floor', () => {
  // The v1.25 noise shape: closing a tab + one git-status check produced a
  // chore card with a long summary, a key file and a known type — 0.65+,
  // injected into every prompt. With zero edited files it now caps at 0.25.
  const micro = makeSession({
    summary:
      'A brief session was recorded involving a git state check on the main branch and the closing of package.json, with no further edits.',
    keyFiles: ['package.json'],
    keyTopics: ['git', 'version control'],
    rawEventCount: 3,
    observationType: 'chore',
    editedFileCount: 0,
  });
  const q = scoreSessionQuality(micro);
  assert.ok(q.score <= 0.25, `expected ≤0.25, got ${q.score} (${q.reasons.join(', ')})`);
  assert.ok(q.reasons.some((r) => r.includes('no files edited')));
});

test('quality — a zero-edit research session with real depth is NOT capped as passive', () => {
  const research = makeSession({
    summary:
      'Reviewed the MCP server implementation and its test suite alongside the package configuration to verify existing functionality.',
    keyFiles: ['src/mcpServer.ts', 'package.json', 'src/test/mcpServer.test.ts'],
    keyTopics: ['MCP server', 'testing'],
    rawEventCount: 12,
    observationType: 'research',
    editedFileCount: 0,
  });
  const q = scoreSessionQuality(research);
  assert.ok(q.score > 0.25, `research session wrongly capped: ${q.reasons.join(', ')}`);
});

test('quality — pre-v1.26 session without editedFileCount is never treated as passive', () => {
  const legacy = makeSession({
    summary:
      'A brief session was recorded involving a git state check on the main branch and the closing of package.json, with no further edits.',
    keyFiles: ['package.json'],
    keyTopics: ['git'],
    rawEventCount: 3,
    observationType: 'chore',
    // editedFileCount deliberately undefined
  });
  const q = scoreSessionQuality(legacy);
  assert.ok(
    !q.reasons.some((r) => r.includes('no files edited')),
    'unknown activity must not trigger the passive cap',
  );
});

test('quality — a single unclassified editor event stays below the injection floor', () => {
  const capture = makeSession({
    summary: 'Editor activity: opened package.json while reviewing the dependency list',
    keyTopics: ['package.json'],
    rawEventCount: 1,
    observationType: 'unknown',
  });
  assert.ok(scoreSessionQuality(capture).score < 0.3);
  const decided = { ...capture, decisions: ['pin the release tooling to node 20'] };
  assert.ok(scoreSessionQuality(decided).score > 0.2);
});

test('quality — empty/noise session scores low', () => {
  const r = scoreSessionQuality(makeSession({ summary: 'x' }));
  assert.ok(r.score < 0.3, `expected <0.3, got ${r.score}`);
});

test('quality — rich grounded session scores high', () => {
  const r = scoreSessionQuality(
    makeSession({
      summary: 'Refactored auth middleware to use the shared session validator across all routes.',
      observationType: 'refactor',
      decisions: ['use shared validator'],
      decisionEvidence: [[{ eventId: 'e1', kind: 'file_edit' } as any]],
      keyFiles: ['src/auth.ts'],
      keyTopics: ['auth'],
      rawEventCount: 12,
      compressorMode: 'lm',
    }),
  );
  assert.ok(r.score >= 0.8, `expected >=0.8, got ${r.score}`);
});

test('quality — ungrounded decisions do not earn the evidence signal', () => {
  const r = scoreSessionQuality(
    makeSession({
      summary: 'Made a change to the file',
      decisions: ['did a thing'],
      decisionEvidence: [[]],
      rawEventCount: 5,
    }),
  );
  assert.ok(!r.reasons.some((x) => x.includes('hasGroundedDecision')));
});
