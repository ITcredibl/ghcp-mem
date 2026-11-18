import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearGitCaches,
  dirtyPaths,
  parseRenameRecords,
  parseStatusZ,
  resolveRenames,
  SourceSubject,
  sourceReports,
  verdictOf,
} from '../sourceStatus';
import { semanticTextSignature } from '../textSignature';

test('verdictOf: missing outranks changed, which outranks partial; current needs every file verified', () => {
  assert.equal(verdictOf(['verified', 'verified']), 'current');
  assert.equal(verdictOf(['verified', 'unhashed']), 'partial');
  assert.equal(verdictOf(['verified', 'drifted']), 'changed');
  assert.equal(verdictOf(['moved', 'verified']), 'changed');
  assert.equal(verdictOf(['drifted', 'missing']), 'missing');
  assert.equal(verdictOf(['unhashed']), 'unverified');
  assert.equal(verdictOf([]), 'unverified');
});

test('resolveRenames follows a chain of renames and ignores commits before the capture', () => {
  const log = [
    '1700000300',
    'R100\tlib/a.ts\tcore/a.ts',
    '1700000100',
    'R100\ta.ts\tlib/a.ts',
    '1699999000',
    'R100\told.ts\ta.ts',
  ].join('\n');
  const moves = resolveRenames(parseRenameRecords(log), 1_700_000_000_000);
  assert.equal(moves.get('a.ts'), 'core/a.ts');
  assert.equal(moves.has('old.ts'), false);
});

test('git answers are reused until they are cleared, so a recent edit can read as its earlier state', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghcp-git-cache-'));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=test',
        '-c',
        'user.email=test@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: dir, stdio: 'ignore' },
    );
  try {
    git('init', '-q');
    writeFileSync(join(dir, 'a.ts'), 'export const a = 1;\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'init');
    writeFileSync(join(dir, 'a.ts'), 'export const a = 2;\n');
    assert.deepEqual([...(await dirtyPaths(dir, ['a.ts']))], ['a.ts']);
    git('checkout', '--', 'a.ts');
    assert.deepEqual(
      [...(await dirtyPaths(dir, ['a.ts']))],
      ['a.ts'],
      'the earlier answer is reused',
    );
    clearGitCaches();
    assert.deepEqual([...(await dirtyPaths(dir, ['a.ts']))], []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseStatusZ counts modified, untracked and both sides of a rename as dirty', () => {
  const output = [' M src/a.ts', '?? notes.md', 'R  lib/new.ts', 'src/old.ts', ''].join('\0');
  assert.deepEqual([...parseStatusZ(output)].sort(), [
    'lib/new.ts',
    'notes.md',
    'src/a.ts',
    'src/old.ts',
  ]);
});

test('sourceReports gives each memory its own verdict on a real repository', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-sources-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      [
        '-c',
        'user.name=t',
        '-c',
        'user.email=t@example.com',
        '-c',
        'commit.gpgsign=false',
        ...args,
      ],
      { cwd: directory, stdio: 'ignore' },
    );
  const base = new Map([
    ['stable.ts', 'export const stable = 1;\n'],
    ['drift.ts', 'export const drift = 1;\n'],
    ['dirty.ts', 'export const dirty = 1;\n'],
    ['move.ts', 'export const move = 1;\n'],
    ['gone.ts', 'export const gone = 1;\n'],
    ['legacy.ts', 'export const legacy = 1;\n'],
  ]);
  for (const [name, text] of base) writeFileSync(join(directory, name), text);
  git('init', '-q', '-b', 'main');
  git('add', '.');
  git('commit', '-q', '-m', 'base');

  // Changes after capture: a committed edit, an uncommitted edit, a committed move and a committed deletion.
  writeFileSync(join(directory, 'drift.ts'), 'export const drift = 2;\n');
  git('commit', '-q', '-am', 'edit drift');
  writeFileSync(join(directory, 'dirty.ts'), 'export const dirty = 2;\n');
  mkdirSync(join(directory, 'lib'));
  git('mv', 'move.ts', 'lib/move.ts');
  git('commit', '-q', '-m', 'move');
  git('rm', '-q', 'gone.ts');
  git('commit', '-q', '-m', 'remove');

  const sealed = (name: string) => ({ [name]: semanticTextSignature(base.get(name) ?? '') });
  const subjects: SourceSubject[] = [
    { id: 'current', endTime: 0, keyFiles: ['stable.ts'], keyFileHashes: sealed('stable.ts') },
    { id: 'uncommitted', endTime: 0, keyFiles: ['dirty.ts'], keyFileHashes: sealed('dirty.ts') },
    { id: 'committed', endTime: 0, keyFiles: ['drift.ts'], keyFileHashes: sealed('drift.ts') },
    { id: 'moved', endTime: 0, keyFiles: ['move.ts'], keyFileHashes: sealed('move.ts') },
    { id: 'missing', endTime: 0, keyFiles: ['gone.ts'], keyFileHashes: sealed('gone.ts') },
    {
      id: 'partial',
      endTime: 0,
      keyFiles: ['stable.ts', 'legacy.ts'],
      keyFileHashes: sealed('stable.ts'),
    },
  ];
  const reports = await sourceReports(subjects, directory);

  assert.equal(reports.get('current')?.verdict, 'current');
  assert.equal(reports.get('current')?.historical, false);
  assert.equal(reports.get('uncommitted')?.verdict, 'changed');
  assert.deepEqual(reports.get('uncommitted')?.files, [
    { path: 'dirty.ts', state: 'drifted', dirty: true },
  ]);
  assert.deepEqual(reports.get('committed')?.files, [{ path: 'drift.ts', state: 'drifted' }]);
  assert.deepEqual(reports.get('moved')?.files, [
    { path: 'move.ts', state: 'moved', movedTo: 'lib/move.ts' },
  ]);
  assert.equal(reports.get('moved')?.verdict, 'changed');
  assert.deepEqual(reports.get('missing')?.files, [{ path: 'gone.ts', state: 'missing' }]);
  assert.equal(reports.get('missing')?.verdict, 'missing');
  assert.equal(reports.get('missing')?.historical, true);
  assert.equal(reports.get('partial')?.verdict, 'partial');

  const withoutRepository = await sourceReports(subjects.slice(0, 1), undefined);
  assert.equal(withoutRepository.get('current')?.verdict, 'unverified');
});
