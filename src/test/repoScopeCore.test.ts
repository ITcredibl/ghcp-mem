import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  deriveRepoScopeFromDirectory,
  normalizeRemoteUrl,
  originFromGitConfig,
  repoScopeForRemote,
} from '../repoScopeCore';

const ORIGIN = '[remote "origin"]\n\turl = git@github.com:Acme/Widgets.git\n';
const idFor = (normalized: string): string =>
  createHash('sha256').update(`git:${normalized}`).digest('hex').slice(0, 16);

test('repoScopeCore: remote URL forms normalise to one repository', () => {
  assert.equal(normalizeRemoteUrl('git@github.com:Acme/Widgets.git'), 'github.com/acme/widgets');
  assert.equal(
    normalizeRemoteUrl('https://github.com/acme/widgets.git'),
    'github.com/acme/widgets',
  );
  assert.equal(normalizeRemoteUrl('ssh://git@github.com/acme/widgets'), 'github.com/acme/widgets');
});

test('repoScopeCore: only the origin remote identifies the repository', () => {
  const upstreamOnly = '[remote "upstream"]\n\turl = https://example.com/other.git\n';
  assert.equal(originFromGitConfig(upstreamOnly + ORIGIN), 'github.com/acme/widgets');
  assert.equal(originFromGitConfig(upstreamOnly), undefined);
});

test('repoScopeCore: a fork is a separate repository, so upstream memories stay out of it', () => {
  const upstream = repoScopeForRemote(normalizeRemoteUrl('https://github.com/acme/widgets.git'));
  const fork = repoScopeForRemote(normalizeRemoteUrl('https://github.com/someone/widgets.git'));
  assert.notEqual(fork.id, upstream.id);
});

test('repoScopeCore: a subdirectory derives the same id the extension assigns', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'ghcp-scope-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), ORIGIN);
  const nested = join(root, 'src', 'deep');
  mkdirSync(nested, { recursive: true });
  assert.deepEqual(await deriveRepoScopeFromDirectory(nested), {
    id: idFor('github.com/acme/widgets'),
    label: 'github.com/acme/widgets',
    fromGitRemote: true,
  });
});

test('repoScopeCore: a linked worktree resolves to its main repository', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'ghcp-worktree-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const main = join(root, 'main');
  const gitDir = join(main, '.git', 'worktrees', 'feature');
  mkdirSync(gitDir, { recursive: true });
  writeFileSync(join(main, '.git', 'config'), ORIGIN);
  writeFileSync(join(gitDir, 'commondir'), '../..\n');
  const worktree = join(root, 'feature');
  mkdirSync(worktree);
  writeFileSync(join(worktree, '.git'), `gitdir: ${gitDir}\n`);
  assert.equal(
    (await deriveRepoScopeFromDirectory(worktree))?.id,
    idFor('github.com/acme/widgets'),
  );
});

test('repoScopeCore: no origin remote, or no repository, yields no derived scope', async (context) => {
  const root = mkdtempSync(join(tmpdir(), 'ghcp-noremote-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, '.git'));
  writeFileSync(join(root, '.git', 'config'), '[core]\n\tbare = false\n');
  assert.equal(await deriveRepoScopeFromDirectory(root), undefined);
  const plain = mkdtempSync(join(tmpdir(), 'ghcp-plain-'));
  context.after(() => rmSync(plain, { recursive: true, force: true }));
  assert.equal(await deriveRepoScopeFromDirectory(plain), undefined);
});
