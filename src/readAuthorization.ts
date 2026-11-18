/**
 * Read and write authorization for the MCP surface (pure module, no I/O).
 *
 * Every MCP read (tools, task context, resources, derived lessons) and every
 * targeted write (delete, lifecycle, outcome) resolves memories through this
 * module, so the rules live in one reviewable place. The caller's identity and
 * repository scope come from the trusted launcher environment, never from tool
 * arguments.
 */
import { canReadScoped, formatAuthor, parseAuthor } from './memoryScope';
import { evaluateRead, evaluateWrite, OrgMemoryPolicy } from './orgPolicy';
import type { Lesson } from './lessons';
import type { CompressedSession, ContextDatabase } from './types';

/**
 * 'repo': only memories of one repository. 'cross-repo': explicit opt-in to
 * read every repository. 'none': no scope could be resolved, so nothing
 * repository-scoped is readable.
 */
export type ScopeMode = 'repo' | 'cross-repo' | 'none';

export interface ReadContext {
  /** Attributed reader identity from the launcher, when configured. */
  reader?: string;
  mode: ScopeMode;
  /** Repository scope id; set only in 'repo' mode. */
  repoScope?: string;
  policy: OrgMemoryPolicy;
  /** Explains why nothing is readable when mode is 'none'. */
  notice?: string;
}

export interface ScopeResolution {
  mode: ScopeMode;
  repoScope?: string;
  notice?: string;
}

/** Reader identity from launcher env; a malformed value reads as anonymous. */
export function readerFromEnv(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return formatAuthor(parseAuthor(raw));
  } catch {
    return undefined;
  }
}

/**
 * Resolve the repository scope. An explicit GHCP_MEM_REPO_SCOPE wins, then the
 * explicit cross-repository opt-in, then the repository derived from the
 * launcher's working directory. With none of these the server reads nothing
 * repository-scoped, and the notice says how to fix that.
 */
export function resolveScope(
  env: NodeJS.ProcessEnv,
  derivedRepoId: string | undefined,
): ScopeResolution {
  const explicit = env.GHCP_MEM_REPO_SCOPE?.trim();
  if (explicit) return { mode: 'repo', repoScope: explicit };
  if (env.GHCP_MEM_ALLOW_CROSS_REPO === 'true') return { mode: 'cross-repo' };
  if (derivedRepoId) return { mode: 'repo', repoScope: derivedRepoId };
  return {
    mode: 'none',
    notice:
      'No repository scope is configured, so no repository memories are readable or writable. ' +
      'Set GHCP_MEM_REPO_SCOPE, run the server from a git checkout with an origin remote, ' +
      'or set GHCP_MEM_ALLOW_CROSS_REPO=true to read across repositories.',
  };
}

function inScope(session: CompressedSession, ctx: ReadContext): boolean {
  if (ctx.mode === 'cross-repo') return true;
  if (ctx.mode !== 'repo') return false;
  return session.repoScope === ctx.repoScope || session.workspaceId === ctx.repoScope;
}

/**
 * Sessions the reader may see, including retracted ones. Write targeting uses
 * this set so a withdrawn memory stays manageable by anyone allowed to see it.
 */
export function accessibleSessions(
  sessions: readonly CompressedSession[],
  ctx: ReadContext,
): CompressedSession[] {
  return sessions.filter(
    (session) =>
      inScope(session, ctx) &&
      canReadScoped(session, { author: ctx.reader }) &&
      evaluateRead(ctx.policy, session, ctx.reader).allowed,
  );
}

/**
 * Resolve one accessible session by exact id or unique prefix. Returns
 * undefined when no accessible session matches, so unauthorized and absent ids
 * look identical to the caller.
 */
export function resolveAccessibleSession(
  sessions: readonly CompressedSession[],
  ctx: ReadContext,
  id: string,
): CompressedSession | undefined {
  const wanted = id.trim();
  if (!wanted) throw new Error('A nonempty session id is required');
  const candidates = accessibleSessions(sessions, ctx);
  const exact = candidates.find((session) => session.id === wanted);
  const matches = exact ? [exact] : candidates.filter((session) => session.id.startsWith(wanted));
  if (matches.length > 1) throw new Error('Ambiguous session id; use a full id');
  return matches[0];
}

/** Enforce the organization write policy for the reader on the target's scope level. */
export function assertWriteAllowed(
  ctx: ReadContext,
  session: Pick<CompressedSession, 'scopeLevel'>,
): void {
  const decision = evaluateWrite(ctx.policy, {
    scopeLevel: session.scopeLevel,
    author: ctx.reader,
  });
  if (!decision.allowed)
    throw new Error(`Organization memory policy denied the write: ${decision.reason}`);
}

/**
 * The read view behind every MCP read. Retracted memories are excluded. A
 * derived lesson is offered only when each supporting memory exists, is not
 * retracted and is accessible to the reader, and the lesson belongs to the
 * active repository scope.
 */
export function readView(
  db: ContextDatabase,
  ctx: ReadContext,
): { sessions: CompressedSession[]; lessons: Lesson[] } {
  if (ctx.mode === 'none') return { sessions: [], lessons: [] };
  const accessible = new Set(accessibleSessions(db.sessions, ctx).map((session) => session.id));
  const byId = new Map(db.sessions.map((session) => [session.id, session] as const));
  const usable = (id: string): boolean => {
    const session = byId.get(id);
    return session !== undefined && !session.retracted && accessible.has(id);
  };
  return {
    sessions: db.sessions.filter((session) => !session.retracted && accessible.has(session.id)),
    lessons: (db.lessons ?? []).filter(
      (lesson) =>
        (ctx.mode === 'cross-repo' || lesson.scope === ctx.repoScope) &&
        (lesson.sources ?? []).every(usable),
    ),
  };
}

/**
 * The view for delegated surfaces that have no caller identity: language-model
 * tools and the startup block written into workspace files. Their readers are
 * anonymous, so agent-private memories and anything the policy hides from
 * anonymous readers stay out. Repository filtering stays with each caller, which
 * is why this uses cross-repo mode.
 */
export function delegatedView(
  db: ContextDatabase,
  policy: OrgMemoryPolicy,
): { sessions: CompressedSession[]; lessons: Lesson[] } {
  return readView(db, { mode: 'cross-repo', policy });
}
