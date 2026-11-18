/**
 * Source verdicts for a memory's key files, checked against the repository the memory
 * was captured in. Agents get the verdict with each memory, so a current fact can be
 * told apart from historical rationale. Reads files and runs bounded, read-only git
 * queries. Git is optional: without it, renames simply go unseen.
 *
 * Imports no vscode module, so the MCP bundle can use it.
 */
import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { semanticTextSignature } from './textSignature';

export type KeyFileState = 'verified' | 'drifted' | 'moved' | 'missing' | 'unhashed';
export type SourceVerdict = 'current' | 'partial' | 'changed' | 'missing' | 'unverified';

export interface KeyFileSource {
  path: string;
  state: Exclude<KeyFileState, 'verified'>;
  movedTo?: string;
  /** The file has uncommitted changes in the working tree. */
  dirty?: boolean;
}

export interface SourceReport {
  verdict: SourceVerdict;
  /** Anything other than a current verdict: keep the memory, but label it as rationale. */
  historical: boolean;
  /** Only files that are not verified, to keep responses small. */
  files: KeyFileSource[];
  note?: string;
}

export interface SourceSubject {
  id: string;
  endTime: number;
  keyFiles: readonly string[];
  keyFileHashes?: Readonly<Record<string, string>>;
}

const MAX_FILES_PER_MEMORY = 20;
/** Larger files are not re-read on every call; their drift is reported as unhashed. */
const MAX_HASHED_BYTES = 2 * 1024 * 1024;
const RENAME_COMMITS = 500;
const MAX_RENAME_HOPS = 10;
const GIT_TIMEOUT_MS = 5_000;
/**
 * Git answers are reused for a short window, so repeated searches don't run git each time.
 * The cost: an edit made inside the window can read as its earlier state until it expires.
 */
const RENAME_CACHE_MS = 60_000;
const DIRTY_CACHE_MS = 5_000;
const GIT_CACHE_LIMIT = 128;
const renameCache = new Map<string, { at: number; records: Promise<RenameRecord[]> }>();
const dirtyCache = new Map<string, { at: number; dirty: Promise<Set<string>> }>();

/** Forgets cached git answers, so the next check reads the repository again. */
export function clearGitCaches(): void {
  renameCache.clear();
  dirtyCache.clear();
}

const NOTES: Record<Exclude<SourceVerdict, 'current'>, string> = {
  partial: 'Some key files had no capture-time signature, so they were not compared.',
  changed:
    'Key files changed or moved since capture. Kept as historical rationale; verify against the code before acting.',
  missing:
    'Key files are gone and no rename was found. Kept as historical rationale; verify against the code before acting.',
  unverified: 'Not checked against the current source.',
};

/** Missing outranks changed, which outranks partial; current needs every file verified. */
export function verdictOf(states: readonly KeyFileState[]): SourceVerdict {
  if (states.length === 0) return 'unverified';
  if (states.includes('missing')) return 'missing';
  if (states.includes('drifted') || states.includes('moved')) return 'changed';
  if (states.every((state) => state === 'verified')) return 'current';
  if (states.includes('verified')) return 'partial';
  return 'unverified';
}

export function unverifiedReport(note: string): SourceReport {
  return { verdict: 'unverified', historical: true, files: [], note };
}

interface Row {
  path: string;
  rel?: string;
  expected?: string;
  state: KeyFileState;
  movedTo?: string;
}

export async function sourceReports(
  subjects: readonly SourceSubject[],
  root: string | undefined,
): Promise<Map<string, SourceReport>> {
  const reports = new Map<string, SourceReport>();
  if (root === undefined) {
    for (const subject of subjects) {
      reports.set(
        subject.id,
        unverifiedReport('No repository root is available to check against.'),
      );
    }
    return reports;
  }

  const rows = new Map<string, Row[]>();
  let earliestMissing = Number.POSITIVE_INFINITY;
  for (const subject of subjects) {
    const list: Row[] = [];
    for (const path of subject.keyFiles.slice(0, MAX_FILES_PER_MEMORY)) {
      const rel = relativeSafe(path);
      if (rel === undefined) {
        list.push({ path, state: 'unhashed' });
        continue;
      }
      const expected = subject.keyFileHashes?.[path];
      const state = await probe(root, rel, expected);
      list.push({ path, rel, expected, state });
      if (state === 'missing') earliestMissing = Math.min(earliestMissing, subject.endTime);
    }
    rows.set(subject.id, list);
  }

  // A missing file is only "moved" when a rename committed after capture leads to a path that holds it.
  if (earliestMissing !== Number.POSITIVE_INFINITY) {
    const moves = await renamedPaths(root, earliestMissing);
    for (const list of rows.values()) {
      for (const row of list) {
        if (row.state !== 'missing' || row.rel === undefined) continue;
        const target = moves.get(row.rel);
        if (target === undefined) continue;
        if ((await probe(root, target, row.expected)) === 'missing') continue;
        row.state = 'moved';
        row.movedTo = target;
      }
    }
  }

  const candidates = new Set<string>();
  for (const list of rows.values()) {
    for (const row of list) {
      if (row.state === 'verified' || row.rel === undefined) continue;
      candidates.add(row.rel);
      if (row.movedTo !== undefined) candidates.add(row.movedTo);
    }
  }
  const dirty = await dirtyPaths(root, [...candidates]);

  for (const subject of subjects) {
    const list = rows.get(subject.id) ?? [];
    const files: KeyFileSource[] = [];
    for (const row of list) {
      if (row.state === 'verified') continue;
      const isDirty = [row.rel, row.movedTo].some((p) => p !== undefined && dirty.has(p));
      files.push({
        path: row.path,
        state: row.state,
        ...(row.movedTo !== undefined ? { movedTo: row.movedTo } : {}),
        ...(isDirty ? { dirty: true } : {}),
      });
    }
    const verdict = verdictOf(list.map((row) => row.state));
    reports.set(subject.id, {
      verdict,
      historical: verdict !== 'current',
      files,
      ...(verdict === 'current' ? {} : { note: NOTES[verdict] }),
    });
  }
  return reports;
}

/** Nearest directory at or above `start` that holds a `.git` entry (directory or worktree file). */
export async function findRepoRoot(start: string): Promise<string | undefined> {
  let dir = resolve(start);
  for (;;) {
    const hasGit = await fs.stat(join(dir, '.git')).then(
      () => true,
      () => false,
    );
    if (hasGit) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/** One rename from `git log -M --name-status`: old path, new path and commit time (epoch ms). */
export interface RenameRecord {
  from: string;
  to: string;
  committedAt: number;
}

/** Repository rename history, newest commit first. One call serves any number of `since` queries. */
export function renameRecords(root: string): Promise<RenameRecord[]> {
  const cached = renameCache.get(root);
  if (cached && Date.now() - cached.at < RENAME_CACHE_MS) return cached.records;
  if (renameCache.size >= GIT_CACHE_LIMIT) renameCache.clear();
  const records = readRenameRecords(root);
  renameCache.set(root, { at: Date.now(), records });
  return records;
}

async function readRenameRecords(root: string): Promise<RenameRecord[]> {
  const log = await git(root, [
    'log',
    '-M',
    '--name-status',
    '--diff-filter=R',
    '--format=%ct',
    '-n',
    String(RENAME_COMMITS),
  ]);
  return log === undefined ? [] : parseRenameRecords(log);
}

/** Old path to final path for renames committed at or after `since` (epoch ms). */
export async function renamedPaths(root: string, since: number): Promise<Map<string, string>> {
  return resolveRenames(await renameRecords(root), since);
}

/**
 * `git log --format=%ct --name-status` output, newest commit first. Each rename is
 * recorded once per old path (the newest wins), then chains are followed to their end.
 */
/** Rename records from `git log --format=%ct --name-status`: a commit-time line, then that commit's rename lines. */
export function parseRenameRecords(log: string): RenameRecord[] {
  const records: RenameRecord[] = [];
  let committedAt = 0;
  for (const line of log.split('\n')) {
    if (/^\d+$/.test(line)) {
      committedAt = Number(line) * 1000;
      continue;
    }
    const [status, from, to] = line.split('\t');
    if (!status?.startsWith('R') || !from || !to) continue;
    records.push({ from, to, committedAt });
  }
  return records;
}

/**
 * Old path to final path for renames committed at or after `since`. The newest rename of
 * each old path wins, then chains are followed to their end.
 */
export function resolveRenames(
  records: readonly RenameRecord[],
  since: number,
): Map<string, string> {
  const direct = new Map<string, string>();
  for (const { from, to, committedAt } of records) {
    if (committedAt < since || direct.has(from)) continue;
    direct.set(from, to);
  }
  const resolved = new Map<string, string>();
  for (const from of direct.keys()) {
    let to = direct.get(from);
    let hops = 0;
    while (to !== undefined && direct.has(to) && hops < MAX_RENAME_HOPS) {
      to = direct.get(to);
      hops++;
    }
    if (to !== undefined) resolved.set(from, to);
  }
  return resolved;
}

/** Paths with uncommitted changes, staged or not. Both sides of a rename count. */
export async function dirtyPaths(root: string, paths: readonly string[]): Promise<Set<string>> {
  if (paths.length === 0) return new Set();
  const key = `${root}\u0000${[...paths].sort().join('\n')}`;
  const cached = dirtyCache.get(key);
  if (cached && Date.now() - cached.at < DIRTY_CACHE_MS) return cached.dirty;
  if (dirtyCache.size >= GIT_CACHE_LIMIT) dirtyCache.clear();
  const dirty = readDirtyPaths(root, paths);
  dirtyCache.set(key, { at: Date.now(), dirty });
  return dirty;
}

async function readDirtyPaths(root: string, paths: readonly string[]): Promise<Set<string>> {
  const status = await git(root, [
    'status',
    '--porcelain=v1',
    '-z',
    '--untracked-files=all',
    '--',
    ...paths,
  ]);
  return status === undefined ? new Set() : parseStatusZ(status);
}

/** NUL-separated `git status --porcelain=v1 -z`. A rename entry is followed by its origin path. */
export function parseStatusZ(output: string): Set<string> {
  const dirty = new Set<string>();
  const fields = output.split('\0');
  for (let i = 0; i < fields.length; i++) {
    const entry = fields[i];
    if (entry.length < 4) continue;
    dirty.add(entry.slice(3));
    const renamed = entry[0] === 'R' || entry[1] === 'R' || entry[0] === 'C' || entry[1] === 'C';
    if (renamed) {
      i++;
      if (fields[i]) dirty.add(fields[i]);
    }
  }
  return dirty;
}

const execFileAsync = promisify(execFile);

async function git(root: string, args: readonly string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', root, ...args], {
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
    });
    return stdout;
  } catch {
    return undefined;
  }
}

async function probe(
  root: string,
  rel: string,
  expected: string | undefined,
): Promise<KeyFileState> {
  const full = join(root, rel);
  const stat = await fs.stat(full).catch(() => undefined);
  if (stat === undefined || !stat.isFile()) return 'missing';
  if (expected === undefined || stat.size > MAX_HASHED_BYTES) return 'unhashed';
  const text = await fs.readFile(full, 'utf8').catch(() => undefined);
  if (text === undefined) return 'missing';
  return semanticTextSignature(text) === expected ? 'verified' : 'drifted';
}

/** Repository-relative, forward-slash path. Absolute, drive-qualified or `..` paths are not checkable. */
function relativeSafe(path: string): string | undefined {
  const cleaned = path.trim().replace(/\\/g, '/');
  if (cleaned === '' || isAbsolute(cleaned) || /^[a-zA-Z]:/.test(cleaned)) return undefined;
  if (cleaned.split('/').includes('..')) return undefined;
  return cleaned;
}
