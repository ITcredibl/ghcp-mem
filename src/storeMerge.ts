/**
 * Merging the shared store file with another writer's copy. Pure module (no
 * vscode import).
 *
 * The extension, the MCP server and the CI seeder all write one file. A merge never
 * discards another writer's state: sessions are unioned, a tombstone (deletion) wins
 * everywhere, the later lifecycle decision wins, and outcomes and observations are
 * unioned. Merging the same state twice changes nothing.
 */
import type { CompressedSession, ContextDatabase, MemoryOutcome, SessionTombstone } from './types';
import { MAX_OUTCOMES_PER_SESSION } from './outcomes';
import { reconcileLessonSources } from './lessons';

/** Tombstones kept per store. The oldest are dropped first (docs/THREAT_MODEL.md, T22). */
export const MAX_TOMBSTONES = 5000;

export interface MergeReport {
  /** Sessions another writer added that this store did not have. */
  added: CompressedSession[];
  /** Local sessions removed because a tombstone says they were deleted. */
  removed: CompressedSession[];
  changed: boolean;
}

/** Record deletions. Pass only ids that were actually removed. */
export function recordTombstones(
  db: ContextDatabase,
  ids: Iterable<string>,
  now = Date.now(),
): void {
  const known = new Map((db.tombstones ?? []).map((t) => [t.id, t] as const));
  let added = false;
  for (const id of ids) {
    if (known.has(id)) continue;
    known.set(id, { id, deletedAt: now });
    added = true;
  }
  if (added) db.tombstones = capTombstones([...known.values()]);
}

/** Forget deletions for ids that are present again, after an explicit restore or replace. */
export function forgetTombstones(db: ContextDatabase, ids: Iterable<string>): void {
  const drop = new Set(ids);
  if (!db.tombstones?.some((t) => drop.has(t.id))) return;
  db.tombstones = db.tombstones.filter((t) => !drop.has(t.id));
}

/** Fold `external` into `local` in place and report what changed. */
export function mergeInto(local: ContextDatabase, external: ContextDatabase): MergeReport {
  const report: MergeReport = { added: [], removed: [], changed: false };

  const tombstones = mergeTombstones(local.tombstones ?? [], external.tombstones ?? []);
  if (tombstones.changed) {
    local.tombstones = tombstones.list;
    report.changed = true;
  }
  const deleted = new Set((local.tombstones ?? []).map((t) => t.id));

  if (local.sessions.some((s) => deleted.has(s.id))) {
    report.removed = local.sessions.filter((s) => deleted.has(s.id));
    local.sessions = local.sessions.filter((s) => !deleted.has(s.id));
    report.changed = true;
  }

  const byId = new Map(local.sessions.map((s) => [s.id, s] as const));
  for (const incoming of external.sessions) {
    if (!incoming || typeof incoming.id !== 'string' || deleted.has(incoming.id)) continue;
    const current = byId.get(incoming.id);
    if (!current) {
      local.sessions.push(incoming);
      byId.set(incoming.id, incoming);
      report.added.push(incoming);
      report.changed = true;
    } else if (mergeSessionState(current, incoming)) {
      report.changed = true;
    }
  }

  const observations = mergeById(local.observations ?? [], external.observations ?? []);
  if (observations.changed) {
    local.observations = observations.list;
    report.changed = true;
  }

  if (report.removed.length > 0 && local.lessons?.length) {
    const reconciled = reconcileLessonSources(local.lessons, local.sessions);
    if (reconciled.changed) {
      local.lessons = reconciled.lessons;
      report.changed = true;
    }
  }

  const externalTrust = external.trustMigrationV ?? 0;
  if (externalTrust > (local.trustMigrationV ?? 0)) {
    local.trustMigrationV = externalTrust;
    report.changed = true;
  }

  return report;
}

function mergeSessionState(current: CompressedSession, incoming: CompressedSession): boolean {
  let changed = false;
  const incomingLifecycleWins =
    incoming.lifecycle !== undefined &&
    (current.lifecycle === undefined || (incoming.lifecycleAt ?? 0) > (current.lifecycleAt ?? 0));
  if (
    incomingLifecycleWins &&
    (current.lifecycle !== incoming.lifecycle || current.lifecycleAt !== incoming.lifecycleAt)
  ) {
    current.lifecycle = incoming.lifecycle;
    current.lifecycleAt = incoming.lifecycleAt;
    changed = true;
  }
  const outcomes = mergeOutcomes(current.outcomes ?? [], incoming.outcomes ?? []);
  if (outcomes.changed) {
    current.outcomes = outcomes.list;
    changed = true;
  }
  return changed;
}

function outcomeKey(outcome: MemoryOutcome): string {
  return JSON.stringify([
    outcome.observedAt,
    outcome.status,
    outcome.decisionIndex ?? null,
    outcome.reportedBy ?? null,
    outcome.observations,
  ]);
}

function mergeOutcomes(
  local: MemoryOutcome[],
  incoming: MemoryOutcome[],
): { list: MemoryOutcome[]; changed: boolean } {
  const seen = new Set(local.map(outcomeKey));
  const fresh: MemoryOutcome[] = [];
  for (const outcome of incoming) {
    const key = outcomeKey(outcome);
    if (seen.has(key)) continue;
    seen.add(key);
    fresh.push(outcome);
  }
  if (fresh.length === 0) return { list: local, changed: false };
  const combined = [...local, ...fresh].sort((a, b) => a.observedAt - b.observedAt);
  return { list: combined.slice(-MAX_OUTCOMES_PER_SESSION), changed: true };
}

function mergeById<T extends { id: string }>(
  local: T[],
  incoming: T[],
): { list: T[]; changed: boolean } {
  const seen = new Set(local.map((entry) => entry.id));
  const fresh: T[] = [];
  for (const entry of incoming) {
    if (seen.has(entry.id)) continue;
    seen.add(entry.id);
    fresh.push(entry);
  }
  return fresh.length > 0
    ? { list: [...local, ...fresh], changed: true }
    : { list: local, changed: false };
}

function mergeTombstones(
  local: SessionTombstone[],
  incoming: SessionTombstone[],
): { list: SessionTombstone[]; changed: boolean } {
  const known = new Map(local.map((t) => [t.id, t] as const));
  let changed = false;
  for (const tombstone of incoming) {
    if (!isTombstone(tombstone) || known.has(tombstone.id)) continue;
    known.set(tombstone.id, tombstone);
    changed = true;
  }
  return changed ? { list: capTombstones([...known.values()]), changed } : { list: local, changed };
}

function isTombstone(value: unknown): value is SessionTombstone {
  const candidate = value as Partial<SessionTombstone> | null;
  return (
    !!candidate &&
    typeof candidate.id === 'string' &&
    candidate.id.length > 0 &&
    typeof candidate.deletedAt === 'number' &&
    Number.isFinite(candidate.deletedAt)
  );
}

function capTombstones(list: SessionTombstone[]): SessionTombstone[] {
  return list
    .sort((a, b) => a.deletedAt - b.deletedAt || a.id.localeCompare(b.id))
    .slice(-MAX_TOMBSTONES);
}
