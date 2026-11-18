import { test } from 'node:test';
import assert from 'node:assert/strict';
import { InMemoryMemento } from './__mocks__/vscode';
import { ContextStore } from '../contextStore';
import { MemoryLessonsTool, MemorySearchTool } from '../memoryTool';
import { Lesson } from '../lessons';
import { CompressedSession, computeContentHash } from '../types';

function makeSession(id: string, summary: string): CompressedSession {
  const keyFiles = ['a.ts'];
  const keyTopics = ['auth'];
  const decisions: string[] = [];
  const problemsSolved: string[] = [];
  return {
    id,
    workspaceId: 'ws1',
    workspaceName: 'ws',
    startTime: Date.now() - 1000,
    endTime: Date.now(),
    summary,
    observationType: 'feature',
    keyFiles,
    keyTopics,
    decisions,
    problemsSolved,
    rawEventCount: 10,
    userTags: [],
    redactionCount: 0,
    contentHash: computeContentHash({ summary, keyFiles, keyTopics, decisions, problemsSolved }),
  };
}

function lesson(id: string, text: string, sources: string[]): Lesson {
  return {
    id,
    kind: 'semantic',
    text,
    scope: 'repo-a',
    tags: [],
    sources,
    supportCount: sources.length,
    confidence: 0.9,
    createdAt: 1,
    updatedAt: 1,
  };
}

test('language-model tools never return agent-private memories or lessons built on them', async () => {
  const store = new ContextStore(new InMemoryMemento() as any);
  await store.addSession(makeSession('shared-1', 'authentication rotation for shared services'));
  await store.addSession({
    ...makeSession('private-1', 'authentication rotation for private notes'),
    scopeLevel: 'agent' as const,
    author: 'agent:other',
  });
  await store.setLessons([
    lesson('shared-lesson', 'Rotate shared keys quarterly', ['shared-1']),
    lesson('private-lesson', 'Private rotation schedule', ['shared-1', 'private-1']),
  ]);

  const search = await new MemorySearchTool(store).invoke(
    { input: { query: 'authentication' } } as never,
    {} as never,
  );
  const searchText = JSON.stringify(search);
  assert.match(searchText, /shared-1/);
  assert.doesNotMatch(searchText, /private-1|private notes/);

  const lessons = await new MemoryLessonsTool(store).invoke({ input: {} } as never, {} as never);
  const lessonText = JSON.stringify(lessons);
  assert.match(lessonText, /Rotate shared keys quarterly/);
  assert.doesNotMatch(lessonText, /Private rotation schedule/);
});
