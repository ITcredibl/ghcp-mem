/**
 * Repository scope identity shared by the VS Code extension and the standalone
 * MCP server. Pure module (no vscode import) so the server bundle can derive the
 * same identifier the extension assigns to memories captured in a repository.
 */
import { createHash } from 'crypto';
import { promises as fs } from 'fs';
import { dirname, join, resolve } from 'path';

export interface RepoScopeInfo {
  /** Opaque stable identifier (16-hex SHA-256 prefix). */
  id: string;
  /** Human-readable label for UI ("github.com/foo/bar" or workspace name). */
  label: string;
  /** True when the scope was resolved from a git remote (highest-confidence scope). */
  fromGitRemote: boolean;
}

/** Hard ceiling on .git/config size we parse; sane configs are far smaller. */
export const MAX_GIT_CONFIG_BYTES = 1_000_000;

export function hashScopeId(input: string): string {
  return createHash('sha256').update(input).digest('hex').slice(0, 16);
}

/**
 * Normalise common git URL forms so the same repo always maps to the same id:
 *   git@github.com:foo/bar.git    → github.com/foo/bar
 *   https://github.com/foo/bar.git → github.com/foo/bar
 *   ssh://git@github.com/foo/bar  → github.com/foo/bar
 */
export function normalizeRemoteUrl(url: string): string {
  let s = url.trim();
  // SSH shorthand: git@host:path
  const ssh = /^git@([^:]+):(.+)$/.exec(s);
  if (ssh) s = `https://${ssh[1]}/${ssh[2]}`;
  // ssh://, https://, http://
  s = s.replace(/^[a-z]+:\/\//i, '');
  s = s.replace(/^[^@]+@/, ''); // strip user@
  s = s.replace(/\.git$/i, '');
  s = s.replace(/\/+$/g, '');
  return s.toLowerCase();
}

/** The normalised `origin` remote named in a git config body, if one exists. */
export function originFromGitConfig(text: string): string | undefined {
  const match = /\[remote\s+"origin"\][^[]*?url\s*=\s*([^\r\n]+)/i.exec(text);
  return match ? normalizeRemoteUrl(match[1].trim()) : undefined;
}

/** Scope for a normalised remote. The id is persisted with memories, so it must never change. */
export function repoScopeForRemote(normalizedRemote: string): RepoScopeInfo {
  return {
    id: hashScopeId(`git:${normalizedRemote}`),
    label: normalizedRemote,
    fromGitRemote: true,
  };
}

/**
 * Scope for the repository containing `startDir`: walks up to the nearest `.git`
 * and reads its origin remote. Linked worktrees (a `.git` file pointing at the
 * common git directory) resolve to the same remote as their main checkout.
 * Returns undefined when no origin remote is configured.
 */
export async function deriveRepoScopeFromDirectory(
  startDir: string,
): Promise<RepoScopeInfo | undefined> {
  let dir = resolve(startDir);
  for (;;) {
    const config = await readGitConfig(join(dir, '.git'));
    if (config !== undefined) {
      const origin = originFromGitConfig(config);
      return origin ? repoScopeForRemote(origin) : undefined;
    }
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

async function readGitConfig(gitPath: string): Promise<string | undefined> {
  try {
    let gitDir = gitPath;
    if ((await fs.stat(gitPath)).isFile()) {
      const pointer = /^gitdir:\s*(.+)$/m.exec(await fs.readFile(gitPath, 'utf8'));
      if (!pointer) return undefined;
      gitDir = resolve(dirname(gitPath), pointer[1].trim());
      const common = await fs.readFile(join(gitDir, 'commondir'), 'utf8').catch(() => undefined);
      if (common !== undefined) gitDir = resolve(gitDir, common.trim());
    }
    const text = await fs.readFile(join(gitDir, 'config'), 'utf8');
    return text.length <= MAX_GIT_CONFIG_BYTES ? text : undefined;
  } catch {
    return undefined;
  }
}
