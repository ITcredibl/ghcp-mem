/**
 * Relevance of prior-session memory to the editor's current work. Pure module.
 *
 * The startup block used to show the most recent sessions whatever the user was
 * doing. A memory is now relevant only when it shares a meaningful term with the
 * current task: the branch name, the open files or the workspace name. Generic
 * path and branch words (src, main, feature...) never count on their own.
 */
import type { CompressedSession } from './types';
import { extractTerms } from './searchCore';

export interface TaskDescriptor {
  branch?: string;
  openFiles: readonly string[];
  workspaceName?: string;
}

const GENERIC = new Set([
  'app',
  'apps',
  'build',
  'config',
  'core',
  'dist',
  'doc',
  'docs',
  'feat',
  'feature',
  'fix',
  'hotfix',
  'index',
  'lib',
  'main',
  'master',
  'out',
  'package',
  'packages',
  'release',
  'spec',
  'src',
  'test',
  'tests',
  'util',
  'utils',
]);

/** Terms that describe the editor's current work. */
export function taskTerms(task: TaskDescriptor): Set<string> {
  const text = [task.branch ?? '', task.workspaceName ?? '', ...task.openFiles].join(' ');
  return new Set([...extractTerms(text)].filter((term) => !GENERIC.has(term)));
}

/**
 * How many of the task's terms a memory shares. A match in its files or branch
 * weighs double; a match only in its summary, topics or decisions weighs one.
 * Zero means unrelated.
 */
export function sessionRelevance(session: CompressedSession, terms: ReadonlySet<string>): number {
  if (terms.size === 0) return 0;
  const files = extractTerms([...session.keyFiles, session.branchName ?? ''].join(' '));
  const narrative = extractTerms(
    [session.summary, ...session.keyTopics, ...session.decisions].join(' '),
  );
  let score = 0;
  for (const term of terms) {
    if (files.has(term)) score += 2;
    else if (narrative.has(term)) score += 1;
  }
  return score;
}
