import * as vscode from 'vscode';
import {
  CompressedSession,
  ContextDatabase,
  ObservationType,
  SessionTombstone,
  getConfig,
} from './types';
import { EmbeddingFn } from './embeddings';
import { cosineSim } from './vectorMath';
import { embeddingCompatible, NeuralEmbedder, sessionEmbedText } from './neuralEmbedder';
import { redact } from './redactor';
import { serializeDb, deserializeDb, EncryptionMode } from './storageCrypto';
import {
  extractTerms as sharedExtractTerms,
  keywordScore as sharedKeywordScore,
  computeTermStats,
  SessionTermStats,
} from './searchCore';
import { validateSessions } from './validator';
import { getRepoScopeSync } from './repoScope';
import { preserveUnmergeableMirror } from './mirrorGuard';
import { dirname, join } from 'path';
import { readStoreFile, storeSha, withFileLock, writeStoreFileAtomic } from './storeFile';
import { MergeReport, forgetTombstones, mergeInto, recordTombstones } from './storeMerge';
import { aggregateTokenSavings } from './savings';
import { expandQuery } from './queryExpansion';
import { walkSupersedesChain } from './entity';
import {
  Snippet,
  snippetsFromSession,
  snippetScore,
  tokenizeSnippet,
  avgSnippetLen,
} from './snippets';
import { ConflictWarning, detectConflicts } from './conflicts';
import { isBranchValid } from './lifecycle';
import { defaultPolicy, evaluateWrite, OrgMemoryPolicy } from './orgPolicy';
import { delegatedView } from './readAuthorization';
import { ensureTrustMigrated } from './teamSync';
import { retrieve, RetrievalOutcome } from './retrieval';
import {
  AdaptiveWeightsState,
  FeedbackSample,
  SignalName,
  emptyState,
  recordSample,
  recomputeWeights,
  applyRecomputedWeights,
  defaultWeights,
} from './adaptiveWeights';
import { Lesson, reconcileLessonSources } from './lessons';
import { TaskDescriptor, sessionRelevance, taskTerms } from './startupRelevance';
const DB_KEY = 'ghcpMem.contextDatabase';
// Encrypted-at-rest variant (v1.16.0): a string envelope replaces the plain
// object under this separate key so up/downgrades between modes can never
// mistake one format for the other.
const DB_KEY_ENC = 'ghcpMem.contextDatabase.enc';
const ADAPTIVE_KEY = 'ghcpMem.adaptiveWeights';
const DB_VERSION = 2;
const MAX_BACKUPS = 5;
const BACKUP_MIN_INTERVAL_MS = 5 * 60 * 1000;
/** A mirror write waits this long for the store lock, then retries rather than blocking the queue. */
const MIRROR_LOCK_WAIT_MS = 3_000;
const MIRROR_RETRY_MS = 5_000;

export interface SearchFilters {
  type?: ObservationType;
  sinceTs?: number;
  untilTs?: number;
  workspaceOnly?: boolean;
  tag?: string;
  /** Restrict to sessions tagged with this repoScope id (see {@link './repoScope'}). */
  repoScope?: string;
  /**
   * Restrict candidates to these session ids. Delegated readers pass what they may
   * see (see ContextStore.delegatedView); absent means no restriction.
   */
  visibleIds?: ReadonlySet<string>;
}

function withinVisible(filters: SearchFilters, session: CompressedSession): boolean {
  return !filters.visibleIds || filters.visibleIds.has(session.id);
}

/**
 * Optional semantic reranker. Given the query and the fused top-K candidates
 * (id + a short text blob), returns the candidate ids in the model's preferred
 * order. Ids omitted from the result keep their original relative order after
 * the ranked ones. Any throw/empty result falls back to the fusion order, so a
 * reranker can never make retrieval *worse* than the offline baseline.
 */
export type RerankFn = (
  query: string,
  candidates: { id: string; text: string }[],
) => Promise<string[]>;

/**
 * Persistent store with an in-memory inverted index for fast text search.
 * Improvements over claude-mem:
 *   - No SQLite/Bun/Chroma native dependencies — uses VS Code globalState
 *   - Age-based retention (retentionDays) in addition to count-based
 *   - Per-session delete, tag, and export/import
 *   - Typed filters + timeline queries (progressive disclosure pattern)
 */
export class ContextStore implements vscode.Disposable {
  private db: ContextDatabase;
  private index = new Map<string, Set<string>>(); // term → session IDs
  /**
   * Per-session BM25 term statistics, memoised at index time. Eliminates the
   * per-query O(candidates × fields) re-tokenisation that was the dominant cost
   * in `search()` as the store grows. Kept in lockstep with `index` — every
   * `indexSession` writes it, every `removeFromIndex` clears it.
   */
  private termStats = new Map<string, SessionTermStats>();
  private readonly onChangeEmitter = new vscode.EventEmitter<void>();
  readonly onChange = this.onChangeEmitter.event;
  /** Phase 4 pending conflict warnings, kept in memory (not persisted). */
  private pendingConflicts: ConflictWarning[] = [];
  /** Phase 5 adaptive ranking state, persisted separately from the session db. */
  private adaptiveState: AdaptiveWeightsState = emptyState();
  /**
   * Per-session snapshot of the signal values used the last time the session
   * was returned by `search()`. Lets `recordAcceptance` / `recordRejection`
   * feed accurate sample values back into the learner without having to
   * rerun the entire fusion pipeline.
   */
  private lastRetrievalSignals: Map<string, Record<SignalName, number>> = new Map();
  /**
   * Embedder is set lazily via `setEmbedder()` once the proposed
   * vscode.lm embeddings API has been resolved. Kept private so callers
   * can't accidentally replace it with an incompatible function shape.
   */
  private embedder?: EmbeddingFn;
  /**
   * Optional LM reranker (v1.18): when wired, `searchWithEmbedding` reorders
   * the top-K fused candidates with a semantic reranker before freshness
   * filtering. Off by default — the offline BM25 + RRF + recency fusion stays
   * the deterministic baseline, so retrieval never *requires* a model round-trip.
   */
  private reranker?: RerankFn;
  private lastBackupAt = 0;
  /**
   * Current git branch (v1.20.0), set by the extension at activation and
   * refreshed on each compression. When set, retrieval filters out memories
   * whose lifecycle confines them to a DIFFERENT branch (see ./lifecycle).
   * Legacy sessions without a lifecycle are never filtered.
   */
  private currentBranch?: string;
  /** Committed organization memory policy (v1.20.0), loaded by the extension from .github/memory/policy.json. */
  private orgPolicy?: OrgMemoryPolicy;
  /** Why the committed policy could not be read; set means writes and injection are suspended. */
  private orgPolicyError?: string;
  /** Queue to serialize syncToDisk calls and prevent interleaved writes. */
  private syncQueue: Promise<void> = Promise.resolve();
  /**
   * Disk-mirror coalescing (v1.18): a burst of addSession/tag/delete calls
   * used to each re-serialize the WHOLE database and write it to
   * `~/.ghcp-mem/sessions.json`. globalState (the source of truth) is still
   * written on every persist, but the disk mirror — the expensive full-DB
   * JSON serialize + tmp-write + rename — is now debounced so a rapid burst
   * collapses into a single write. `flush()` and `dispose()` force it out.
   */
  private diskDirty = false;
  private diskFlushTimer?: ReturnType<typeof setTimeout>;
  private static readonly DISK_DEBOUNCE_MS = 400;

  /**
   * Set when the stored payload is encrypted but no (or the wrong) key was
   * supplied. Every write path becomes a no-op so a locked-out session can
   * never clobber the encrypted data with an empty database. activate()
   * verifies the key before construction, so this is a defensive backstop.
   */
  private encryptionLockedOut = false;
  /** Hash of the last mirror snapshot this process wrote; a different file on disk was written elsewhere. */
  private lastMirrorSha: string | undefined;
  /** Set after a failed mirror write, so a persistent failure is logged once rather than on every retry. */
  private mirrorWarned = false;

  constructor(
    private readonly globalState: vscode.Memento,
    private readonly backupDir?: vscode.Uri,
    private readonly encryption?: { key: Buffer; mode: EncryptionMode; salt?: Buffer },
    /**
     * The shared store file this store mirrors (see storeFile.ts). Omitted for
     * in-memory stores, so tests and benchmarks never touch the user's profile.
     */
    private readonly mirrorFile?: string,
  ) {
    this.db = this.load();
    // TRUST-001 (v1.22.0): one-shot upgrade of pre-receiver-owned-trust data.
    // The marker persists with the next write, so re-runs can never destroy
    // genuinely local post-migration feedback.
    const migrated = ensureTrustMigrated(this.db);
    if (migrated > 0)
      console.log(
        `[GHCP-MEM] trust migration: conservatively re-stamped ${migrated} field(s) on team-origin memories; use /accept to re-establish local trust.`,
      );
    // Chunk index rebuild to avoid blocking the extension host on large stores.
    this.rebuildIndexAsync().then(() => {
      // Run retention once at startup (not on every addSession).
      this.enforceRetention().catch(() => {});
    });
    // Load any previously-learned adaptive ranking state. Failure is fine —
    // the system simply behaves as the static ranker until enough signal
    // accumulates again.
    try {
      const stored = this.globalState.get<AdaptiveWeightsState>(ADAPTIVE_KEY);
      if (stored && stored.weights) {
        this.adaptiveState = stored;
      }
    } catch {
      /* keep empty state */
    }
  }

  /** Wire in a (possibly async) embedding function once the API is available. */
  setEmbedder(fn: EmbeddingFn): void {
    this.embedder = fn;
  }

  /** Whether an embedder has been wired in. */
  hasEmbedder(): boolean {
    return !!this.embedder;
  }

  /** Wire in an optional LM reranker. Retrieval stays offline until this is set. */
  setReranker(fn: RerankFn): void {
    this.reranker = fn;
  }

  /** Whether a reranker has been wired in. */
  hasReranker(): boolean {
    return !!this.reranker;
  }

  /**
   * Reorder the fused candidates with the wired reranker over the top-K only.
   * Returns the input unchanged when no reranker is set, the query is empty,
   * or the reranker throws / returns nothing — so it is always safe to call.
   */
  private async applyRerank(
    query: string,
    fused: CompressedSession[],
    topK = 20,
  ): Promise<CompressedSession[]> {
    if (!this.reranker || !query.trim() || fused.length < 2) return fused;
    const head = fused.slice(0, topK);
    const tail = fused.slice(topK);
    try {
      const order = await this.reranker(
        query,
        head.map((s) => ({
          id: s.id,
          text: `${s.summary} ${s.keyTopics.join(' ')} ${s.decisions.join(' ')}`.slice(0, 512),
        })),
      );
      if (!order || order.length === 0) return fused;
      const byId = new Map(head.map((s) => [s.id, s]));
      const ranked: CompressedSession[] = [];
      const seen = new Set<string>();
      for (const id of order) {
        const s = byId.get(id);
        if (s && !seen.has(id)) {
          ranked.push(s);
          seen.add(id);
        }
      }
      // Preserve any head candidates the reranker dropped, in fusion order.
      for (const s of head) {
        if (!seen.has(s.id)) ranked.push(s);
      }
      return ranked.concat(tail);
    } catch {
      return fused;
    }
  }

  /**
   * Backfill dense embeddings for sessions captured before an embedder was
   * wired in (or whose best-effort embed failed at capture time). Hybrid
   * search only ranks by cosine similarity for rows that actually carry a
   * vector, so a store seeded from git history — or upgraded from a build
   * without embeddings — silently degrades to keyword+recency-only until
   * those rows are embedded. The weekly janitor calls this to close the gap.
   *
   * Bounded by `limit` per pass so a large cold store amortises the embed
   * cost across several janitor runs instead of stalling one. Persists once
   * at the end. Returns the number of rows embedded.
   */
  async backfillEmbeddings(limit = 200): Promise<number> {
    if (!this.embedder || this.encryptionLockedOut) return 0;
    const pending = this.db.sessions.filter((s) => !s.embedding).slice(0, limit);
    if (pending.length === 0) return 0;
    let embedded = 0;
    for (const s of pending) {
      const text = [
        s.summary,
        ...s.keyTopics,
        ...s.keyFiles,
        ...s.decisions,
        ...s.problemsSolved,
      ].join(' ');
      let vec: number[] | undefined;
      try {
        vec = await this.embedder(text);
      } catch {
        vec = undefined;
      }
      if (!vec) continue;
      // Re-resolve from the live db: a concurrent prune/evict may have dropped
      // the row between scheduling and resolution.
      const current = this.db.sessions.find((row) => row.id === s.id);
      if (!current) continue;
      current.embedding = vec;
      embedded++;
    }
    if (embedded > 0) await this.flush();
    return embedded;
  }

  /** True when writes are suspended to protect an undecryptable store. */
  get isEncryptionLockedOut(): boolean {
    return this.encryptionLockedOut;
  }

  /**
   * Serialize the current db in the store's active format — encrypted
   * envelope when a key is configured, compact JSON otherwise. Single choke
   * point shared by globalState, the disk mirror, and backups.
   */
  private serializeDbString(db: ContextDatabase = this.db): string {
    return serializeDb(db, this.encryption?.key, this.encryption?.mode, this.encryption?.salt);
  }

  /** Parse a raw payload in either format (used by backup restore + tests). */
  parseSerializedDb(raw: string): ContextDatabase | null {
    return deserializeDb<ContextDatabase>(raw, this.encryption?.key);
  }

  /** Route every globalState write through the format-aware path. */
  private async writeGlobalState(): Promise<void> {
    if (this.encryptionLockedOut) return;
    if (this.encryption) {
      await this.globalState.update(DB_KEY_ENC, this.serializeDbString());
      // Remove the plaintext copy — this is the migration step. Runs on every
      // encrypted write, which makes it idempotent and crash-safe.
      await this.globalState.update(DB_KEY, undefined);
    } else {
      await this.globalState.update(DB_KEY, this.db);
      await this.globalState.update(DB_KEY_ENC, undefined);
    }
  }

  private load(): ContextDatabase {
    // Encrypted payload takes precedence — its presence means the last
    // writer had encryption on.
    const enc = this.globalState.get<string>(DB_KEY_ENC);
    if (typeof enc === 'string' && enc.length > 0) {
      const parsed = deserializeDb<ContextDatabase>(enc, this.encryption?.key);
      if (parsed && Array.isArray(parsed.sessions)) {
        if (parsed.version === DB_VERSION) return parsed;
        return { version: DB_VERSION, sessions: parsed.sessions, lastUpdated: Date.now() };
      }
      // Encrypted data exists but we can't read it: fail CLOSED. Suspend all
      // writes so this session can never overwrite the real store.
      this.encryptionLockedOut = true;
      console.error(
        '[GHCP-MEM] store is encrypted but no valid key was supplied — running read-less and write-suspended. Check ghcpMem.storageEncryption.',
      );
      return { version: DB_VERSION, sessions: [], lastUpdated: Date.now() };
    }
    const stored = this.globalState.get<ContextDatabase>(DB_KEY);
    if (stored && stored.version === DB_VERSION) return stored;
    // Migration path — best effort
    if (stored && (stored as any).sessions) {
      return { version: DB_VERSION, sessions: (stored as any).sessions, lastUpdated: Date.now() };
    }
    return { version: DB_VERSION, sessions: [], lastUpdated: Date.now() };
  }

  setCurrentBranch(branch: string | undefined): void {
    this.currentBranch = branch?.trim() || undefined;
  }

  getCurrentBranch(): string | undefined {
    return this.currentBranch;
  }

  setOrgPolicy(policy: OrgMemoryPolicy | undefined): void {
    this.orgPolicy = policy;
    this.orgPolicyError = undefined;
  }

  /**
   * A committed policy that fails to parse fails closed, as it does for MCP reads and
   * writes: writes and startup injection stop until the file is fixed or removed.
   */
  setOrgPolicyError(reason: string): void {
    this.orgPolicy = undefined;
    this.orgPolicyError = reason;
  }

  get orgPolicyState(): 'absent' | 'valid' | 'invalid' {
    if (this.orgPolicyError !== undefined) return 'invalid';
    return this.orgPolicy ? 'valid' : 'absent';
  }

  async addSession(session: CompressedSession): Promise<void> {
    const config = getConfig();
    if (this.orgPolicyError !== undefined) {
      throw new Error(
        `Committed memory policy is invalid, so writes are suspended: ${this.orgPolicyError}`,
      );
    }
    // A memory deleted here or elsewhere must not return through a capture or import that reuses its id.
    if (this.getTombstones().some((t) => t.id === session.id)) return;

    // v1.20.0: committed organization policy gates writes by scope + author
    // kind. No policy (the default) allows everything — enforcement is opted
    // into by committing .github/memory/policy.json.
    if (this.orgPolicy) {
      const decision = evaluateWrite(this.orgPolicy, {
        scopeLevel: session.scopeLevel,
        author: session.author,
      });
      if (!decision.allowed)
        throw new Error(`Organization memory policy denied the write: ${decision.reason}`);
    }

    // v1.13.0: pre-persist quality gate. If qualityPersistFloor > 0 and the
    // session's quality score is below the floor, drop it BEFORE it hits disk.
    // Distinct from `qualityFloor` (which only excludes from injection but
    // keeps the row on disk for janitor review). Pinned (`userTags` has
    // 'pinned') and correction sessions are never gated — they're user-asserted
    // intent. The score uses the same heuristic as the janitor (see
    // src/quality.ts).
    const isUserPinned = session.userTags?.includes('pinned') ?? false;
    if (config.qualityPersistFloor > 0 && !isUserPinned && !session.correctionOf) {
      try {
        const { scoreSessionQuality } = await import('./quality');
        const q = scoreSessionQuality(session);
        if (q.score < config.qualityPersistFloor) {
          console.log(
            `[GHCP-MEM] dropped low-quality capture before persist ` +
              `(score=${q.score.toFixed(2)} < floor=${config.qualityPersistFloor}; ` +
              `id=${session.id.slice(0, 8)})`,
          );
          return;
        }
      } catch (err) {
        console.warn(
          '[GHCP-MEM] pre-persist quality gate failed (non-fatal, persisting anyway):',
          err,
        );
      }
    }

    // Content-hash dedup — if an identical-content session already exists,
    // merge tags + bump endTime instead of creating a new row.
    if (session.contentHash) {
      const dup = this.db.sessions.find((s) => s.contentHash === session.contentHash);
      if (dup) {
        dup.endTime = Math.max(dup.endTime, session.endTime);
        dup.rawEventCount += session.rawEventCount;
        for (const t of session.userTags) if (!dup.userTags.includes(t)) dup.userTags.push(t);
        this.indexSession(dup);
        await this.persist();
        return;
      }
    }

    // Phase 4 conflict detection — runs BEFORE persisting so we see the
    // pre-existing corpus. Warnings are stored in-memory and surfaced via
    // `getPendingConflicts` / `/conflicts`. Detection is best-effort: a
    // failure here must never block session capture.
    try {
      const warnings = detectConflicts(session, this.db.sessions);
      for (const w of warnings) this.pendingConflicts.push(w);
    } catch (err) {
      console.warn('[GHCP-MEM] conflict detection failed (non-fatal):', err);
    }

    this.db.sessions.push(session);
    this.db.lastUpdated = Date.now();
    // Best-effort embedding — runs async after the session is indexed, so
    // it never blocks persistence and failures don't surface to users.
    if (!session.embedding && this.embedder) {
      const text = [
        session.summary,
        ...session.keyTopics,
        ...session.keyFiles,
        ...session.decisions,
        ...session.problemsSolved,
      ].join(' ');
      // Capture the id by value so the closure doesn't pin the session ref;
      // we re-resolve from the live db at write time. Before v1.10.2 we
      // assigned `session.embedding = vec` directly to the captured object,
      // which (a) wrote to a dead reference if enforceSizeCap had evicted
      // the row between scheduling and resolution, and (b) raced with
      // concurrent addSession/persist mutations on the same row.
      const targetId = session.id;
      this.embedder(text)
        .then((vec) => {
          if (!vec) return;
          const current = this.db.sessions.find((s) => s.id === targetId);
          if (!current) return; // evicted between scheduling and resolution
          current.embedding = vec;
          this.writeGlobalState().then(undefined, () => {});
        })
        .catch(() => {});
    }

    this.indexSession(session);

    if (this.db.sessions.length > config.maxStoredSessions) {
      const dropped = this.db.sessions.splice(
        0,
        this.db.sessions.length - config.maxStoredSessions,
      );
      for (const d of dropped) this.removeFromIndex(d);
      recordTombstones(
        this.db,
        dropped.map((d) => d.id),
      );
    }
    // Size cap is the last line of defence after count/age limits.
    this.enforceSizeCap();
    await this.persist();
  }

  /**
   * Age-based retention. Ages by time-IN-STORE, not event time: seeded
   * git-history sessions and imported pack sessions carry historical
   * endTimes by design (that's their timeline value), so they age from
   * `importedAt` instead. Before v1.15.0 this filter used endTime alone,
   * which silently deleted every seeded session older than retentionDays
   * on the next startup — the bench-real harness caught it.
   */
  async enforceRetention(): Promise<void> {
    const config = getConfig();
    if (!config.retentionDays || config.retentionDays <= 0) return;
    const cutoff = Date.now() - config.retentionDays * 24 * 60 * 60 * 1000;
    const expired = this.db.sessions.filter((s) => Math.max(s.endTime, s.importedAt ?? 0) < cutoff);
    if (expired.length === 0) return;
    const expiredSet = new Set(expired);
    for (const s of expired) this.removeFromIndex(s);
    this.db.sessions = this.db.sessions.filter((s) => !expiredSet.has(s));
    recordTombstones(
      this.db,
      expired.map((s) => s.id),
    );
    this.reconcileLessonEvidence();
    await this.persist();
  }

  /**
   * Byte-size cap on the serialised store. After count + age retention, if
   * JSON.stringify(db) is still over the configured MB threshold, evict the
   * oldest sessions until we're under cap. Returns the number evicted.
   *
   * Cheap to compute (single stringify) and runs only on persist, so it
   * never blocks the UI thread for long. Skipped when cap is 0 or negative.
   */
  enforceSizeCap(): number {
    const config = getConfig();
    if (!config.maxStoreSizeMB || config.maxStoreSizeMB <= 0) return 0;
    const capBytes = config.maxStoreSizeMB * 1024 * 1024;
    if (this.db.sessions.length === 0) return 0;

    // Single stringify upfront — the loop below only stringifies the *evicted*
    // session (small, bounded) and tracks the running total, so the whole
    // operation is O(n) instead of O(n²) on a store that's well over cap.
    const initial = JSON.stringify(this.db);
    if (initial.length <= capBytes) return 0;
    let remainingBytes = initial.length;

    // Evict oldest endTime first until under cap or down to one session.
    const sorted = [...this.db.sessions].sort((a, b) => a.endTime - b.endTime);
    let evicted = 0;
    const evictedIds: string[] = [];
    for (const s of sorted) {
      if (this.db.sessions.length <= 1) break;
      this.removeFromIndex(s);
      const idx = this.db.sessions.indexOf(s);
      if (idx !== -1) this.db.sessions.splice(idx, 1);
      // Subtract the bytes contributed by this session (JSON entry + `,` separator).
      // Approximate (object key overhead in containing array is constant per element)
      // but close enough — we re-verify with one final stringify below if needed.
      remainingBytes -= JSON.stringify(s).length + 1;
      evicted++;
      evictedIds.push(s.id);
      if (remainingBytes <= capBytes) break;
    }
    recordTombstones(this.db, evictedIds);
    return evicted;
  }

  getAllSessions(): CompressedSession[] {
    return [...this.db.sessions];
  }

  getWorkspaceSessions(): CompressedSession[] {
    const wsId = vscode.workspace.workspaceFolders?.[0]?.uri.toString();
    if (!wsId) return [...this.db.sessions];
    return this.db.sessions.filter((s) => s.workspaceId === wsId);
  }

  /**
   * Sessions tagged with the same repo scope as the currently open workspace.
   *
   * Backward-compat: sessions captured before `repoScope` was stamped
   * (pre-Phase-1.6) still match if their `workspaceId` equals the current
   * workspace URI. Otherwise upgraders would silently lose access to all
   * pre-existing memories the moment the default scope flipped to 'repo'.
   *
   * When no workspace is open (tests, sentinel scope), return all sessions —
   * there is nothing to scope against.
   */
  getRepoSessions(repoScopeId?: string): CompressedSession[] {
    const id = repoScopeId ?? getRepoScopeSync().id;
    if (!id || id === 'no-workspace') return [...this.db.sessions];
    const wsId = vscode.workspace.workspaceFolders?.[0]?.uri.toString();
    return this.db.sessions.filter(
      (s) => s.repoScope === id || (!s.repoScope && !!wsId && s.workspaceId === wsId),
    );
  }

  getById(idOrPrefix: string): CompressedSession | undefined {
    return this.db.sessions.find((s) => s.id === idOrPrefix || s.id.startsWith(idOrPrefix));
  }

  /**
   * Phase 3 multi-hop helper: return the full supersession lineage for a
   * session, oldest → newest. Useful for retrieval renderers that want to
   * show "this decision evolved through 3 prior versions" so the developer
   * understands the current decision isn't context-free.
   *
   * Returns `[session]` for sessions with no supersession history, or an
   * empty array when the ID is unknown.
   */
  getLineage(id: string): CompressedSession[] {
    const sessionsById = new Map<string, CompressedSession>();
    for (const s of this.db.sessions) sessionsById.set(s.id, s);
    return walkSupersedesChain(id, sessionsById);
  }

  /**
   * For each session in `results`, attach its lineage (oldest → newest) and
   * a list of symbol IDs surfaced via decisionEvidence. Consumers like the
   * chat /search command surface these as "see also" hints so a single
   * retrieval hop can carry an entire decision narrative + entity pointer
   * without forcing follow-up queries.
   */
  enrichWithMultiHop(results: CompressedSession[]): Array<{
    session: CompressedSession;
    lineage: CompressedSession[];
    relatedSymbols: string[];
    relatedFiles: string[];
  }> {
    const sessionsById = new Map<string, CompressedSession>();
    for (const s of this.db.sessions) sessionsById.set(s.id, s);
    return results.map((session) => {
      const lineage = walkSupersedesChain(session.id, sessionsById);
      const symbolSet = new Set<string>();
      const fileSet = new Set<string>();
      for (const evList of [
        ...(session.decisionEvidence ?? []),
        ...(session.problemEvidence ?? []),
      ]) {
        for (const ev of evList) {
          if (ev.symbolId) symbolSet.add(ev.symbolId);
          if (ev.filePath) fileSet.add(ev.filePath);
        }
      }
      return {
        session,
        lineage,
        relatedSymbols: [...symbolSet].slice(0, 5),
        relatedFiles: [...fileSet].slice(0, 5),
      };
    });
  }

  async deleteSession(id: string): Promise<boolean> {
    if (!this.db.sessions.some((s) => s.id === id)) await this.pullExternal();
    const i = this.db.sessions.findIndex((s) => s.id === id);
    if (i === -1) return false;
    const [removed] = this.db.sessions.splice(i, 1);
    this.removeFromIndex(removed);
    recordTombstones(this.db, [removed.id]);
    this.reconcileLessonEvidence();
    await this.persist();
    return true;
  }

  /** Batch-delete multiple sessions with a single persist() call. */
  async deleteSessions(ids: string[]): Promise<number> {
    const idSet = new Set(ids);
    const toRemove = this.db.sessions.filter((s) => idSet.has(s.id));
    if (toRemove.length === 0) return 0;
    for (const s of toRemove) this.removeFromIndex(s);
    this.db.sessions = this.db.sessions.filter((s) => !idSet.has(s.id));
    recordTombstones(
      this.db,
      toRemove.map((s) => s.id),
    );
    this.reconcileLessonEvidence();
    await this.persist();
    return toRemove.length;
  }

  /** Lessons must not outlive the sessions they were derived from. */
  private reconcileLessonEvidence(): void {
    if (!this.db.lessons?.length) return;
    this.db.lessons = reconcileLessonSources(this.db.lessons, this.db.sessions).lessons;
  }

  async addTag(id: string, tag: string): Promise<boolean> {
    const s = this.getById(id);
    if (!s) return false;
    if (!s.userTags.includes(tag)) {
      s.userTags.push(tag);
      this.indexSession(s);
      await this.persist();
    }
    return true;
  }

  /** Remove a tag; returns true when the session existed (regardless of whether the tag was present). */
  async removeTag(id: string, tag: string): Promise<boolean> {
    const s = this.getById(id);
    if (!s) return false;
    const idx = s.userTags.indexOf(tag);
    if (idx !== -1) {
      s.userTags.splice(idx, 1);
      this.indexSession(s);
      await this.persist();
    }
    return true;
  }

  // ── Phase 2: supersession / retraction / correction mutators ───────────────

  /**
   * Mark `newerId` as superseding `olderId`. Both rows are retained on disk
   * so the audit trail survives; retrieval down-ranks `olderId` and skips it
   * for startup injection. Returns false when either ID is unknown.
   */
  async setSupersedes(newerId: string, olderId: string): Promise<boolean> {
    if (newerId === olderId) return false;
    const newer = this.getById(newerId);
    const older = this.getById(olderId);
    if (!newer || !older) return false;
    newer.supersedes = older.id;
    older.supersededBy = newer.id;
    // If a pending conflict warning matches this supersession, mark it
    // acknowledged so the user doesn't keep seeing it in /conflicts.
    this.acknowledgeConflict(newer.id, `Resolved via /supersede ${olderId.substring(0, 8)}`);
    await this.persist();
    return true;
  }

  /**
   * Retract a session so retrieval and injection skip it. The row stays on
   * disk so the developer can recover via the audit log; `undoRetract` clears
   * the flag.
   */
  async setRetracted(id: string, reason?: string): Promise<boolean> {
    const s = this.getById(id);
    if (!s) return false;
    s.retracted = true;
    if (reason && reason.trim()) {
      const customRules = getConfig().customRedactionRules;
      s.retractedReason = redact(reason, {
        redactSecrets: true,
        honorPrivateTags: true,
        customRules,
      }).text;
    }
    await this.persist();
    return true;
  }

  /** Reverse a previous `setRetracted` call. */
  async undoRetract(id: string): Promise<boolean> {
    const s = this.getById(id);
    if (!s) return false;
    if (!s.retracted) return true;
    s.retracted = false;
    s.retractedReason = undefined;
    await this.persist();
    return true;
  }

  /**
   * Mark a session as noise — same effect as the ingestion quality gate
   * deciding the session was low value. The row stays on disk; retrieval
   * and injection exclude it. `undoNoise` clears the flag.
   *
   * When `feedLearner` is set (the user-driven `/noise` path, as opposed to
   * the janitor's automatic re-scoring), we also push a negative sample into
   * the adaptive ranker so an explicit "this was noise" verdict nudges the
   * ranking weights — closing the feedback loop the same way `/reject` does.
   */
  async setNoise(id: string, feedLearner = false): Promise<boolean> {
    const s = this.getById(id);
    if (!s) return false;
    s.lowQuality = true;
    if (feedLearner) this.feedAdaptiveSample(s.id, -1);
    await this.persist();
    return true;
  }

  async undoNoise(id: string): Promise<boolean> {
    const s = this.getById(id);
    if (!s) return false;
    if (!s.lowQuality) return true;
    s.lowQuality = false;
    await this.persist();
    return true;
  }

  /**
   * Stamp `correctionId` as a correction of `originalId`. Use after
   * persisting a new session that captures the corrected information
   * (e.g. produced by the `/correct` chat command).
   */
  async addCorrection(originalId: string, correctionId: string): Promise<boolean> {
    if (originalId === correctionId) return false;
    const original = this.getById(originalId);
    const correction = this.getById(correctionId);
    if (!original || !correction) return false;
    correction.correctionOf = original.id;
    // Also chain supersession so retrieval treats the correction as the
    // authoritative version while the original stays on disk.
    original.supersededBy = correction.id;
    correction.supersedes = original.id;
    await this.persist();
    return true;
  }

  // ── Phase 2: local telemetry counters ─────────────────────────────────────

  /**
   * Throttled persistence for telemetry-only mutations. Counter writes can
   * fire on every search() call — we don't want to round-trip globalState
   * and the JSON mirror that often, so we coalesce into a 5 s window.
   */
  private telemetryDirty = false;
  private telemetryFlushTimer?: NodeJS.Timeout;
  private readonly TELEMETRY_FLUSH_MS = 5_000;

  private scheduleTelemetryFlush(): void {
    this.telemetryDirty = true;
    if (this.telemetryFlushTimer) return;
    this.telemetryFlushTimer = setTimeout(() => {
      this.telemetryFlushTimer = undefined;
      if (this.telemetryDirty) {
        this.telemetryDirty = false;
        void this.persist().catch(() => {});
      }
    }, this.TELEMETRY_FLUSH_MS);
  }

  /** Bump the retrieved counter for every session in `ids`. */
  bumpRetrieved(ids: readonly string[]): void {
    if (ids.length === 0) return;
    const now = Date.now();
    let any = false;
    for (const id of ids) {
      const s = this.getById(id);
      if (!s) continue;
      const u = s.usage ?? { retrieved: 0, lastRetrievedAt: 0, accepted: 0, rejected: 0 };
      u.retrieved += 1;
      u.lastRetrievedAt = now;
      s.usage = u;
      any = true;
    }
    if (any) this.scheduleTelemetryFlush();
  }

  /** Record that the developer found a retrieved memory useful. */
  async recordAcceptance(id: string): Promise<boolean> {
    const s = this.getById(id);
    if (!s) return false;
    const u = s.usage ?? { retrieved: 0, lastRetrievedAt: 0, accepted: 0, rejected: 0 };
    u.accepted += 1;
    u.lastInteractionAt = Date.now();
    s.usage = u;
    this.feedAdaptiveSample(id, 1);
    await this.persist();
    return true;
  }

  /** Record that the developer found a retrieved memory unhelpful or wrong. */
  async recordRejection(id: string): Promise<boolean> {
    const s = this.getById(id);
    if (!s) return false;
    const u = s.usage ?? { retrieved: 0, lastRetrievedAt: 0, accepted: 0, rejected: 0 };
    u.rejected += 1;
    u.lastInteractionAt = Date.now();
    s.usage = u;
    this.feedAdaptiveSample(id, -1);
    await this.persist();
    return true;
  }

  /**
   * Phase 5: pump a feedback sample into the adaptive learner. Uses the
   * per-signal snapshot captured by the last search(). When no snapshot
   * exists (e.g. user accepts a session they navigated to manually) we
   * skip — no signal values means no learning signal.
   *
   * Recomputes weights every time a sample lands. The recomputation is
   * deliberately cheap (5 floating-point ops) and bounded by MAX_STEP so
   * a burst of feedback can't whipsaw the ranker.
   */
  private feedAdaptiveSample(sessionId: string, feedback: 1 | -1): void {
    const values = this.lastRetrievalSignals.get(sessionId);
    if (!values) return;
    const sample: FeedbackSample = { values, feedback };
    recordSample(this.adaptiveState, sample);
    const next = recomputeWeights(this.adaptiveState);
    this.adaptiveState = applyRecomputedWeights(this.adaptiveState, next);
    // Persist asynchronously — adaptive state lives in its own globalState
    // key so we don't entangle it with the session DB serialisation path.
    this.globalState.update(ADAPTIVE_KEY, this.adaptiveState).then(undefined, () => {});
  }

  /** Phase 5: expose the current adaptive weights (defensive copy). */
  getAdaptiveWeights(): Record<SignalName, number> {
    return { ...this.adaptiveState.weights };
  }

  /** Phase 5: total feedback samples observed (test/diagnostic surface). */
  getAdaptiveSampleCount(): { accepted: number; rejected: number } {
    return {
      accepted: this.adaptiveState.acceptedCount,
      rejected: this.adaptiveState.rejectedCount,
    };
  }

  /** Phase 5: reset learned weights to defaults (escape hatch + tests). */
  async resetAdaptiveWeights(): Promise<void> {
    this.adaptiveState = emptyState();
    await this.globalState.update(ADAPTIVE_KEY, this.adaptiveState);
  }

  // ── Derived lessons (semantic + procedural memory) ────────────────────────

  /** Return all consolidated lessons (defensive copy of the array). */
  getLessons(): Lesson[] {
    return [...(this.db.lessons ?? [])];
  }

  /**
   * Sessions and lessons an anonymous delegated reader (language-model tools, the
   * startup block written into workspace files) may see. Fails closed while the
   * committed policy is invalid.
   */
  delegatedView(): { sessions: CompressedSession[]; lessons: Lesson[] } {
    if (this.orgPolicyError !== undefined) return { sessions: [], lessons: [] };
    return delegatedView(this.db, this.orgPolicy ?? defaultPolicy());
  }

  /** Look up a lesson by full id or unique id prefix. */
  getLessonById(idOrPrefix: string): Lesson | undefined {
    const key = idOrPrefix.trim();
    if (!key) return undefined;
    const all = this.db.lessons ?? [];
    return all.find((l) => l.id === key) ?? all.find((l) => l.id.startsWith(key));
  }

  /**
   * Replace the full lesson set — used by the janitor after a consolidation
   * pass. Persists immediately so the on-disk JSON (which the stdio MCP
   * server reads) stays in sync.
   */
  async setLessons(lessons: Lesson[]): Promise<void> {
    this.db.lessons = lessons;
    await this.persist();
  }

  /**
   * Add or merge a single authored (pinned) lesson — the hot-path "remember
   * this" write. If a lesson with the same id already exists we keep the
   * pinned flag and refresh its text/tags rather than duplicating.
   */
  async addLesson(lesson: Lesson): Promise<void> {
    const all = this.db.lessons ?? [];
    const existing = all.find((l) => l.id === lesson.id);
    if (existing) {
      existing.text = lesson.text;
      existing.tags = Array.from(new Set([...existing.tags, ...lesson.tags])).slice(0, 12);
      existing.pinned = true;
      existing.updatedAt = lesson.updatedAt;
      existing.confidence = Math.max(existing.confidence, lesson.confidence);
    } else {
      all.push(lesson);
    }
    this.db.lessons = all;
    await this.persist();
  }

  /** Delete a lesson by id or prefix. Returns true if one was removed. */
  async deleteLesson(idOrPrefix: string): Promise<boolean> {
    const all = this.db.lessons ?? [];
    const before = all.length;
    this.db.lessons = all.filter((l) => l.id !== idOrPrefix && !l.id.startsWith(idOrPrefix));
    if (this.db.lessons.length === before) return false;
    await this.persist();
    return true;
  }

  /**
   * Force a pending telemetry flush — useful in tests and at extension
   * deactivation. No-op when nothing is queued.
   */
  async flushTelemetry(): Promise<void> {
    if (this.telemetryFlushTimer) {
      clearTimeout(this.telemetryFlushTimer);
      this.telemetryFlushTimer = undefined;
    }
    if (this.telemetryDirty) {
      this.telemetryDirty = false;
      await this.persist();
    }
  }

  /** Phase 4: return unacknowledged conflict warnings, newest first. */
  getPendingConflicts(): ConflictWarning[] {
    return [...this.pendingConflicts]
      .filter((w) => !w.acknowledged)
      .sort((a, b) => b.detectedAt - a.detectedAt);
  }

  /** Mark a conflict warning as acknowledged (e.g. after the user /supersedes). */
  acknowledgeConflict(newSessionId: string, reason?: string): boolean {
    const w = this.pendingConflicts.find((x) => x.newSessionId === newSessionId && !x.acknowledged);
    if (!w) return false;
    w.acknowledged = true;
    if (reason) w.acknowledgedReason = reason;
    return true;
  }

  /**
   * Progressive-disclosure search with RRF (reciprocal rank fusion) over
   * keyword-match and recency ranks, plus filters.
   *
   * Inspired by the hybrid-search approach in hjertefolger/cortex, but
   * implemented without vector embeddings — we fuse keyword-rank with
   * recency-rank using `1/(k+rank)` with k=60, then add an exponential
   * recency decay boost.
   *
   * Phase 1 grounding tweaks:
   *  - Soft union over inverted-index hits (not hard intersection) so a
   *    single rare-term miss no longer zeroes recall. The match-ratio
   *    becomes a ranking signal instead.
   *  - Per-session confidence (set at compression time) nudges ranking up
   *    or down so well-evidenced memories outrank ungrounded ones.
   *
   * Phase 2 Slice A enhancements:
   *  - Query intent classification reweights signals (recency-heavy for
   *    "what was I doing yesterday", BM25-heavy for entity lookups).
   *  - Co-occurrence query expansion recovers matches when the developer
   *    phrases the query differently from how the session was captured.
   *  - Retracted sessions are excluded outright.
   *  - Superseded sessions are down-ranked (kept for audit but pushed below
   *    their replacement).
   *  - Local reinforcement (`usage.retrieved` + accept/reject ratio) gently
   *    boosts memories the developer interacts with repeatedly.
   *  - Returned sessions get their `usage.retrieved` counter bumped, with
   *    throttled persistence so we don't write on every search.
   */
  search(
    query: string,
    filters: SearchFilters = {},
    limit = 10,
    queryEmbedding?: number[],
  ): CompressedSession[] {
    const baseTerms = this.extractTerms(query);

    // Query expansion: extend the term set with co-occurring terms drawn
    // from the inverted index. Tagged so we don't trigger the match-ratio
    // bonus for matches that came purely from expansion (we still want the
    // original-query match to dominate ranking).
    const expansionTerms = new Set<string>(
      expandQuery(baseTerms, this.index, this.db.sessions.length, {
        // O(seeds × termsPerSession) co-occurrence tally — see queryExpansion.
        sessionTerms: (id) => this.termStats.get(id)?.wtf.keys(),
      }),
    );

    const wsId = vscode.workspace.workspaceFolders?.[0]?.uri.toString();

    // Candidate set via inverted index — SOFT UNION. Take every session that
    // matches at least one query term, plus a count of how many ORIGINAL
    // (un-expanded) terms each session matched. The match-ratio is used
    // later as a ranking signal so sessions that hit more terms still win,
    // but a single rare-term miss no longer zeroes out recall.
    const termMatchCount = new Map<string, number>();
    let hadAnyTerm = false;
    for (const term of baseTerms) {
      hadAnyTerm = true;
      const hits = this.index.get(term);
      if (!hits || hits.size === 0) continue;
      for (const id of hits) {
        termMatchCount.set(id, (termMatchCount.get(id) ?? 0) + 1);
      }
    }
    // Expansion terms broaden the candidate pool without contributing to
    // match-ratio.
    const expansionMatched = new Set<string>();
    for (const term of expansionTerms) {
      const hits = this.index.get(term);
      if (!hits) continue;
      for (const id of hits) expansionMatched.add(id);
    }

    let candidates: CompressedSession[];
    if (hadAnyTerm) {
      candidates = this.db.sessions.filter(
        (s) => termMatchCount.has(s.id) || expansionMatched.has(s.id),
      );
    } else {
      // No query → return everything (recency fusion will sort it).
      candidates = [...this.db.sessions];
    }

    // Filter retracted sessions — they're kept on disk for audit but never
    // surface in retrieval.
    candidates = candidates.filter((s) => !s.retracted && withinVisible(filters, s));

    // v1.20.0: lifecycle branch validity — memories below `merged` captured on
    // a DIFFERENT branch are speculative here and excluded. Sessions without a
    // lifecycle (all pre-1.20 data) always pass.
    if (this.currentBranch)
      candidates = candidates.filter((s) => isBranchValid(s, this.currentBranch));

    // Filters
    if (filters.type) candidates = candidates.filter((s) => s.observationType === filters.type);
    if (filters.sinceTs) candidates = candidates.filter((s) => s.endTime >= filters.sinceTs!);
    if (filters.untilTs) candidates = candidates.filter((s) => s.startTime <= filters.untilTs!);
    if (filters.workspaceOnly && wsId)
      candidates = candidates.filter((s) => s.workspaceId === wsId);
    if (filters.tag) candidates = candidates.filter((s) => s.userTags.includes(filters.tag!));
    if (filters.repoScope) {
      // Mirror getRepoSessions: legacy sessions without repoScope still match
      // if their workspaceId equals the current workspace.
      candidates = candidates.filter(
        (s) =>
          s.repoScope === filters.repoScope || (!s.repoScope && !!wsId && s.workspaceId === wsId),
      );
    }

    // Unified pipeline (v1.22.0, RET-003): calibration, fusion, duplicate
    // collapse and relevance labeling are shared with the stdio MCP server —
    // this method only contributes candidate pre-filtering (index + expansion
    // + scope filters above) and the extension-specific adapters below.
    const expansionOnly = new Set([...expansionMatched].filter((id) => !termMatchCount.has(id)));
    const outcome = retrieve(candidates, query ?? '', limit, {
      statsFor: (s) => this.statsFor(s),
      workspaceId: wsId,
      ...(queryEmbedding
        ? {
            embedQuery: () => queryEmbedding,
            embeddingFor: (s) => s.embedding,
            embeddingProviderVersion: 'extension-embedder/1',
          }
        : {}),
      learnedWeights: this.adaptiveState.weights ?? defaultWeights(),
      expansionOnly,
    });
    // Snapshot the per-signal values so a later accept/reject can feed them
    // back into the adaptive learner.
    for (const [id, sig] of outcome.signals) this.lastRetrievalSignals.set(id, sig);
    const result = outcome.items.map((item) => item.session);
    // Phase 2 reinforcement: bump retrieved counters with throttled persist.
    // Only fires when the query had at least one term — empty-query "browse"
    // calls (timeline/recent) shouldn't pollute the reinforcement signal.
    if (hadAnyTerm && result.length > 0) {
      this.bumpRetrieved(result.map((s) => s.id));
    }
    return result;
  }

  /**
   * Async variant that also uses embeddings when available and, when enabled,
   * filters out sessions whose key files no longer exist in the workspace
   * (mirrors GitHub agentic memory's codebase-validation pass). When the
   * local neural provider is active (v1.23.0), this routes through the
   * hybrid-semantic pipeline instead.
   */
  async searchWithEmbedding(
    query: string,
    filters: SearchFilters = {},
    limit = 10,
  ): Promise<CompressedSession[]> {
    if (this.neural && query && query.trim()) {
      const overFetchSem = Math.max(limit * 3, limit + 5);
      const outcome = await this.searchDetailedSemantic(query, filters, overFetchSem);
      return this.filterByFreshness(
        outcome.items.map((item) => item.session),
        limit,
      );
    }
    let vec: number[] | undefined;
    if (this.embedder && query && query.trim()) {
      try {
        vec = await this.embedder(query);
      } catch {
        /* ignore */
      }
    }
    // Over-fetch so post-filtering by freshness still yields ~limit results.
    const overFetch = Math.max(limit * 3, limit + 5);
    const raw = this.search(query, filters, overFetch, vec);
    const reranked = await this.applyRerank(query, raw);
    return this.filterByFreshness(reranked, limit);
  }

  /**
   * Local neural provider (v1.23.0, RET-001). Set by the activation path when
   * the pinned semantic assets are present and the setting allows; null means
   * lexical-only. `neuralLoadError` records a configured-but-failed provider
   * so searches report the explicit 'lexical-fallback' state.
   */
  neural: NeuralEmbedder | undefined;
  neuralLoadError: string | undefined;

  /** How many sessions carry a vector compatible with the ACTIVE provider. */
  semanticIndexStatus(): { embedded: number; total: number; provider?: string } {
    const total = this.db.sessions.length;
    if (!this.neural) return { embedded: 0, total };
    const embedded = this.db.sessions.filter((s) =>
      embeddingCompatible(
        s.embeddingMeta,
        s.embedding,
        this.neural!.providerId,
        this.neural!.dims,
        s.contentHash,
      ),
    ).length;
    return { embedded, total, provider: this.neural.providerId };
  }

  /**
   * Resolve provider-compatible vectors for `sessions`, computing and
   * PERSISTING up to `budget` missing ones (RET-002: vectors carry provider
   * identity + contentHash; incompatible or stale vectors are replaced, so an
   * updated memory cannot retain a stale embedding). Most recent first, so
   * coverage accrues toward the memories most likely to be retrieved.
   */
  async ensureSemanticVectors(
    sessions: readonly CompressedSession[],
    budget = 64,
    onProgress?: (done: number, total: number) => void,
  ): Promise<Map<string, number[]>> {
    const neural = this.neural;
    const vectors = new Map<string, number[]>();
    if (!neural) return vectors;
    const missing: CompressedSession[] = [];
    for (const s of sessions) {
      if (
        embeddingCompatible(
          s.embeddingMeta,
          s.embedding,
          neural.providerId,
          neural.dims,
          s.contentHash,
        )
      ) {
        vectors.set(s.id, s.embedding!);
      } else {
        missing.push(s);
      }
    }
    missing.sort((a, b) => b.endTime - a.endTime);
    const todo = missing.slice(0, Math.max(0, budget));
    let done = 0;
    for (const s of todo) {
      const vec = await neural.embedPassage(sessionEmbedText(s));
      s.embedding = vec;
      s.embeddingMeta = {
        provider: neural.providerId,
        dims: neural.dims,
        contentHash: s.contentHash,
      };
      vectors.set(s.id, vec);
      onProgress?.(++done, todo.length);
    }
    if (todo.length > 0) await this.persist();
    return vectors;
  }

  /**
   * Hybrid-semantic search (RET-001) — the extension counterpart of the MCP
   * server's `searchSessionsSemantic`, sharing the unified pipeline and the
   * same candidate shape: the FULL filter-passing pool (no inverted-index
   * gate, no query expansion), so identical data + provider produce identical
   * results on both paths (RET-006). Lexical-only `search()` keeps the index
   * + expansion as a declared store-side capability difference.
   */
  async searchDetailedSemantic(
    query: string,
    filters: SearchFilters = {},
    limit = 10,
  ): Promise<RetrievalOutcome> {
    const wsId = vscode.workspace.workspaceFolders?.[0]?.uri.toString();
    let candidates = this.db.sessions.filter((s) => !s.retracted && withinVisible(filters, s));
    if (this.currentBranch)
      candidates = candidates.filter((s) => isBranchValid(s, this.currentBranch));
    if (filters.type) candidates = candidates.filter((s) => s.observationType === filters.type);
    if (filters.sinceTs) candidates = candidates.filter((s) => s.endTime >= filters.sinceTs!);
    if (filters.untilTs) candidates = candidates.filter((s) => s.startTime <= filters.untilTs!);
    if (filters.workspaceOnly && wsId)
      candidates = candidates.filter((s) => s.workspaceId === wsId);
    if (filters.tag) candidates = candidates.filter((s) => s.userTags.includes(filters.tag!));
    if (filters.repoScope) {
      candidates = candidates.filter(
        (s) =>
          s.repoScope === filters.repoScope || (!s.repoScope && !!wsId && s.workspaceId === wsId),
      );
    }

    const neural = this.neural;
    let outcome: RetrievalOutcome;
    if (!neural) {
      outcome = retrieve(candidates, query ?? '', limit, {
        statsFor: (s) => this.statsFor(s),
        workspaceId: wsId,
        learnedWeights: this.adaptiveState.weights ?? defaultWeights(),
        ...(this.neuralLoadError ? { semanticFallback: this.neuralLoadError } : {}),
      });
    } else {
      try {
        const vectors = await this.ensureSemanticVectors(candidates);
        const queryVec = await neural.embedQuery(query ?? '');
        const semanticSim = new Map<string, number>();
        for (const [id, vec] of vectors) semanticSim.set(id, cosineSim(queryVec, vec));
        outcome = retrieve(candidates, query ?? '', limit, {
          statsFor: (s) => this.statsFor(s),
          workspaceId: wsId,
          learnedWeights: this.adaptiveState.weights ?? defaultWeights(),
          semanticSim,
          semanticProvider: neural.providerId,
          semanticThresholds: neural.thresholds,
        });
        // SEM-002: disclose vector coverage of the eligible pool.
        outcome.semanticCoverage = { eligible: candidates.length, searched: vectors.size };
      } catch (err) {
        outcome = retrieve(candidates, query ?? '', limit, {
          statsFor: (s) => this.statsFor(s),
          workspaceId: wsId,
          learnedWeights: this.adaptiveState.weights ?? defaultWeights(),
          semanticFallback: `semantic inference failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
    }
    for (const [id, sig] of outcome.signals) this.lastRetrievalSignals.set(id, sig);
    if ((query ?? '').trim() && outcome.items.length > 0) {
      this.bumpRetrieved(outcome.items.map((item) => item.session.id));
    }
    return outcome;
  }

  /**
   * Drop sessions with too many missing key files. Honours the
   * `validateAgainstCodebase` + `freshnessFloor` config knobs. Safe to call on
   * any list — if validation is disabled or there's no workspace, returns the
   * input slice unchanged.
   */
  async filterByFreshness(
    sessions: CompressedSession[],
    limit: number,
  ): Promise<CompressedSession[]> {
    const cfg = getConfig();
    if (!cfg.validateAgainstCodebase || cfg.freshnessFloor <= 0 || sessions.length === 0) {
      return sessions.slice(0, limit);
    }
    try {
      const results = await validateSessions(sessions);
      const kept: CompressedSession[] = [];
      for (const s of sessions) {
        const r = results.get(s.id);
        // Missing validation (e.g. no workspace) — keep, don't penalise.
        if (!r || r.emptyKeyFiles) {
          kept.push(s);
        }
        // Use grounded freshness (drift-aware) when available, fall back to
        // plain freshness for legacy results / tests that don't populate it.
        else if ((r.groundedFreshness ?? r.freshness) >= cfg.freshnessFloor) {
          kept.push(s);
        }
        if (kept.length >= limit) break;
      }
      return kept;
    } catch (err) {
      // Validator failure is non-fatal (we always have something to return),
      // but it indicates a real bug — surface it so the user can find it in
      // the developer console instead of silently degrading retrieval.
      console.warn(
        '[GHCP-MEM] filterByFreshness validator failed; returning unfiltered slice:',
        err,
      );
      return sessions.slice(0, limit);
    }
  }

  /** Timeline: sessions in chronological order within a time window. */
  timeline(centerTs: number, windowHours = 24, limit = 10): CompressedSession[] {
    const half = windowHours * 60 * 60 * 1000;
    const lo = centerTs - half;
    const hi = centerTs + half;
    return [...this.db.sessions]
      .filter((s) => s.startTime >= lo && s.startTime <= hi)
      .sort((a, b) => a.startTime - b.startTime)
      .slice(0, limit);
  }

  /**
   * Phase 4 chunk-level retrieval. Returns the top-N snippets matching the
   * query, ranked by BM25 + recency + decayed confidence + match-ratio.
   * Snippets are derived from sessions on demand (no extra storage), and
   * filtering is consistent with `search()`:
   *
   *   - Retracted parent sessions excluded.
   *   - Superseded parent sessions down-ranked (kept for audit).
   *   - WorkspaceOnly/repoScope filters honoured via the parent session.
   *
   * Cheap by design: O(snippets) scan per query — fine for the typical
   * store size (≤10K sessions, ≤100K snippets). For larger corpora the
   * caller can pass `prefilteredSessions` to scope to a candidate set
   * already narrowed by the session-level search.
   */
  searchSnippets(
    query: string,
    filters: SearchFilters = {},
    limit = 10,
    prefilteredSessions?: CompressedSession[],
  ): Snippet[] {
    const wsId = vscode.workspace.workspaceFolders?.[0]?.uri.toString();
    const sessionPool = prefilteredSessions ?? this.db.sessions;

    // Apply session-level filters before decomposing so we don't bother
    // building snippets for sessions we'd reject anyway.
    let scoped = sessionPool.filter((s) => !s.retracted && withinVisible(filters, s));
    if (this.currentBranch) scoped = scoped.filter((s) => isBranchValid(s, this.currentBranch));
    if (filters.type) scoped = scoped.filter((s) => s.observationType === filters.type);
    if (filters.sinceTs) scoped = scoped.filter((s) => s.endTime >= filters.sinceTs!);
    if (filters.untilTs) scoped = scoped.filter((s) => s.startTime <= filters.untilTs!);
    if (filters.workspaceOnly && wsId) scoped = scoped.filter((s) => s.workspaceId === wsId);
    if (filters.tag) scoped = scoped.filter((s) => s.userTags.includes(filters.tag!));
    if (filters.repoScope) {
      scoped = scoped.filter(
        (s) =>
          s.repoScope === filters.repoScope || (!s.repoScope && !!wsId && s.workspaceId === wsId),
      );
    }

    const snippets: Snippet[] = [];
    for (const s of scoped) snippets.push(...snippetsFromSession(s));
    if (snippets.length === 0) return [];

    const terms = tokenizeSnippet(query);
    if (terms.size === 0) {
      // No query terms → return snippets newest-first.
      return [...snippets].sort((a, b) => b.emittedAt - a.emittedAt).slice(0, limit);
    }

    const avgDocLen = avgSnippetLen(snippets);
    const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000;
    const now = Date.now();
    const scored = snippets
      .map((sn) => {
        const keyword = snippetScore(sn, terms, avgDocLen);
        if (keyword === 0) return undefined;
        const age = Math.max(0, now - sn.emittedAt);
        const decay = Math.pow(2, -age / HALF_LIFE_MS) * 0.3;
        const wsBoost = wsId && sn.workspaceId === wsId ? 0.15 : 0;
        const conf = sn.confidence ?? 0.5;
        const confBoost = (conf - 0.5) * 0.1;
        const supersededPenalty = sn.supersededBy ? -0.3 : 0;
        return { sn, score: keyword + decay + wsBoost + confBoost + supersededPenalty };
      })
      .filter((e): e is { sn: Snippet; score: number } => !!e)
      .sort((a, b) => b.score - a.score || b.sn.emittedAt - a.sn.emittedAt);

    return scored.slice(0, limit).map((e) => e.sn);
  }

  getRelevantSessions(query: string, maxResults?: number): CompressedSession[] {
    const config = getConfig();
    const filters: SearchFilters = {};
    if (config.scope === 'workspace') filters.workspaceOnly = true;
    else if (config.scope === 'repo') filters.repoScope = getRepoScopeSync().id;
    return this.search(query, filters, maxResults ?? config.contextRetrievalCount);
  }

  getRecentSessions(count: number): CompressedSession[] {
    const workspace = this.getWorkspaceSessions();
    return workspace.slice(-count);
  }

  /**
   * Pick the top-N workspace sessions for startup auto-injection.
   *
   * Combines recency (7-day exponential decay) with explicit importance
   * signals so that a pinned/decision-bearing session can outrank a
   * recent-but-empty one. Falls back to pure recency when no signals exist.
   *
   * Score = recencyScore + importanceScore, where:
   *   recencyScore   = exp(-days / 7) * 10           // 0..10
   *   importanceScore = (userTags ? 10 : 0)
   *                   + (decisions.length ? 4 : 0)
   *                   + (problemsSolved.length ? 4 : 0)
   *                   + (observationType !== 'unknown' ? 1 : 0)
   *
   * With a task, only memories that share a term with it are candidates, and
   * relevance outranks recency.
   *
   * Returns sessions in chronological (oldest-first) order to keep the
   * inject narrative flowing forwards — matching the existing
   * `getRecentSessions` contract used by the chat participant.
   */
  getStartupCandidates(count: number, task?: TaskDescriptor): CompressedSession[] {
    const config = getConfig();
    // Choose the candidate pool based on the configured scope.
    let workspace: CompressedSession[];
    if (config.scope === 'repo') workspace = this.getRepoSessions();
    else if (config.scope === 'user') workspace = this.getAllSessions();
    else workspace = this.getWorkspaceSessions();
    // Always union in sessions tagged as "global" (org standards, naming,
    // WAF, etc.) regardless of scope — these are the explicit allow-list
    // for cross-repo knowledge.
    const globalTags = config.globalTags ?? [];
    if (globalTags.length > 0) {
      const seen = new Set(workspace.map((s) => s.id));
      for (const s of this.db.sessions) {
        if (seen.has(s.id)) continue;
        if (s.userTags.some((t) => globalTags.includes(t.toLowerCase()))) {
          workspace.push(s);
          seen.add(s.id);
        }
      }
    }
    if (workspace.length === 0) return [];
    // The brief is written where every agent in the workspace reads it, so it
    // carries only what a delegated reader may see. Superseded sessions stay on
    // disk for audit but must not surface as current guidance.
    const visible = new Set(this.delegatedView().sessions.map((s) => s.id));
    workspace = workspace.filter((s) => visible.has(s.id) && !s.supersededBy && !s.lowQuality);
    if (workspace.length === 0) return [];
    // With a task, only memories that share a term with it are candidates at all.
    const terms = task ? taskTerms(task) : undefined;
    if (terms) {
      workspace = workspace.filter((s) => sessionRelevance(s, terms) > 0);
      if (workspace.length === 0) return [];
    }
    // Conflict-aware: if a newer session in the pool contradicts an older
    // one (shared file/topic + contradiction marker), drop the older side
    // so the injected brief doesn't carry both contradicting decisions.
    const dropped = new Set<string>();
    for (const s of workspace) {
      const others = workspace.filter((o) => o.id !== s.id && o.startTime < s.startTime);
      const warnings = detectConflicts(s, others);
      for (const w of warnings) {
        for (const c of w.candidates) dropped.add(c.sessionId);
      }
    }
    if (dropped.size > 0) workspace = workspace.filter((s) => !dropped.has(s.id));
    if (workspace.length === 0) return [];
    const now = Date.now();
    const DAY = 86_400_000;
    const scored = workspace.map((s) => {
      const days = Math.max(0, (now - s.startTime) / DAY);
      const recency = Math.exp(-days / 7) * 10;
      const importance =
        (s.userTags.length ? 10 : 0) +
        (s.decisions.length ? 4 : 0) +
        (s.problemsSolved.length ? 4 : 0) +
        (s.observationType !== 'unknown' ? 1 : 0);
      // v1.26.0: salience, not recency alone — a substantive session from
      // last week outranks this morning's thin one. Unknown scores (pre-v1.26
      // sessions) sit at the midpoint rather than being penalised.
      const salience = (s.qualityScore ?? 0.5) * 8 + (s.confidence ?? 0.5) * 4;
      const relevance = terms ? sessionRelevance(s, terms) * 10 : 0;
      return { s, score: recency + importance + salience + relevance };
    });
    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return b.s.startTime - a.s.startTime; // tie-break: newer first
    });
    const top = scored.slice(0, count).map((x) => x.s);
    // Return oldest-first so the inject reads chronologically.
    top.sort((a, b) => a.startTime - b.startTime);
    return top;
  }

  /** Remove every memory, including ones only another writer has seen. */
  async clear(): Promise<void> {
    await this.pullExternal();
    recordTombstones(
      this.db,
      this.db.sessions.map((s) => s.id),
    );
    this.db.sessions = [];
    this.index.clear();
    this.reconcileLessonEvidence();
    this.db.lastUpdated = Date.now();
    await this.persist();
  }

  async clearWorkspace(): Promise<number> {
    const wsId = vscode.workspace.workspaceFolders?.[0]?.uri.toString();
    if (!wsId) return 0;
    await this.pullExternal();
    const toRemove = this.db.sessions.filter((s) => s.workspaceId === wsId);
    if (toRemove.length === 0) return 0;
    for (const s of toRemove) this.removeFromIndex(s);
    this.db.sessions = this.db.sessions.filter((s) => s.workspaceId !== wsId);
    recordTombstones(
      this.db,
      toRemove.map((s) => s.id),
    );
    this.reconcileLessonEvidence();
    this.db.lastUpdated = Date.now();
    await this.persist();
    return toRemove.length;
  }

  async purgeSession(id: string): Promise<boolean> {
    return this.deleteSession(id);
  }

  async exportToJson(): Promise<string> {
    return JSON.stringify(this.db, null, 2);
  }

  async importFromJson(
    json: string,
    merge = true,
  ): Promise<{ imported: number; skippedInvalid: number }> {
    const parsed = JSON.parse(json) as ContextDatabase;
    if (!parsed || !Array.isArray(parsed.sessions)) {
      throw new Error('Invalid memory JSON format');
    }
    if (!merge) {
      await this.pullExternal();
      recordTombstones(
        this.db,
        this.db.sessions.map((s) => s.id),
      );
      this.db.sessions = [];
      this.index.clear();
    }
    // A merge never resurrects a memory this store deleted; a replace starts empty.
    const existingIds = new Set([
      ...this.db.sessions.map((s) => s.id),
      ...(merge ? this.getTombstones().map((t) => t.id) : []),
    ]);
    const importedIds: string[] = [];
    const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    let imported = 0;
    let skippedInvalid = 0;
    const r = (txt: string) => redact(txt, { redactSecrets: true, honorPrivateTags: true }).text;
    for (const s of parsed.sessions) {
      // Skip sessions with missing or malformed IDs to prevent injection.
      if (typeof s.id !== 'string' || !uuidRe.test(s.id)) {
        skippedInvalid++;
        continue;
      }
      if (existingIds.has(s.id)) continue;
      // Re-run redaction on import to protect against unredacted third-party data.
      const sanitized: CompressedSession = {
        ...s,
        summary: r(s.summary),
        decisions: (s.decisions ?? []).map(r),
        problemsSolved: (s.problemsSolved ?? []).map(r),
        keyTopics: (s.keyTopics ?? []).map(r),
      };
      this.db.sessions.push(sanitized);
      this.indexSession(sanitized);
      importedIds.push(sanitized.id);
      imported++;
    }
    forgetTombstones(this.db, importedIds);
    this.db.sessions.sort((a, b) => a.startTime - b.startTime);
    await this.persist();
    return { imported, skippedInvalid };
  }

  getStats() {
    const ws = this.getWorkspaceSessions();
    const today = new Date();
    const isSameLocalDay = (ts: number) => {
      const d = new Date(ts);
      return (
        d.getFullYear() === today.getFullYear() &&
        d.getMonth() === today.getMonth() &&
        d.getDate() === today.getDate()
      );
    };

    const todaySessions = this.db.sessions.filter((s) => isSameLocalDay(s.endTime));
    const todaySavings = aggregateTokenSavings(todaySessions);
    const lifetimeSavings = aggregateTokenSavings(this.db.sessions);

    const ratios = this.db.sessions
      .map((s) => aggregateTokenSavings([s]).compressionRatio)
      .filter((r) => r > 1);
    const avgCompressionRatio = ratios.length
      ? Math.round((ratios.reduce((a, b) => a + b, 0) / ratios.length) * 10) / 10
      : 1;

    return {
      totalSessions: this.db.sessions.length,
      workspaceSessions: ws.length,
      todaySessions: todaySessions.length,
      todayEstimatedTokensSaved: Math.round(todaySavings.tokensSaved),
      todayEstimatedRawTokens: Math.round(todaySavings.rawTokens),
      todayEstimatedCompactTokens: Math.round(todaySavings.compactTokens),
      lifetimeEstimatedTokensSaved: Math.round(lifetimeSavings.tokensSaved),
      lifetimeEstimatedRawTokens: Math.round(lifetimeSavings.rawTokens),
      lifetimeEstimatedCompactTokens: Math.round(lifetimeSavings.compactTokens),
      avgCompressionRatio,
      totalCompactTokens: Math.round(lifetimeSavings.compactTokens),
      oldestSession: this.db.sessions.length ? this.db.sessions[0].startTime : null,
      newestSession: this.db.sessions.length
        ? this.db.sessions[this.db.sessions.length - 1].endTime
        : null,
      totalRedactions: this.db.sessions.reduce((a, s) => a + (s.redactionCount ?? 0), 0),
    };
  }

  // ── Internals ──

  /** Keyword-frequency score over weighted fields. Public-ish for tests. */
  keywordScore(
    s: CompressedSession,
    terms: Set<string>,
    wsId: string | undefined,
    avgDocLen?: number,
  ): number {
    return sharedKeywordScore(s, terms, wsId, avgDocLen);
  }

  private indexSession(s: CompressedSession): void {
    const fields = [
      s.summary,
      ...s.keyFiles,
      ...s.keyTopics,
      ...s.decisions,
      ...s.problemsSolved,
      ...s.userTags,
      s.observationType,
    ];
    const tokens = this.extractTerms(fields.join(' '));
    for (const t of tokens) {
      let set = this.index.get(t);
      if (!set) {
        set = new Set();
        this.index.set(t, set);
      }
      set.add(s.id);
    }
    // Memoise BM25 term stats alongside the inverted index. Recomputed here on
    // every field-affecting mutation (add, dup-merge, tag/untag, sanitize).
    this.termStats.set(s.id, computeTermStats(s));
  }

  private removeFromIndex(s: CompressedSession): void {
    // O(terms-in-session) instead of the previous O(total-unique-terms-in-store).
    // We rebuild the same token set the indexer used so we only touch the
    // buckets that could possibly contain this session id.
    const fields = [
      s.summary,
      ...s.keyFiles,
      ...s.keyTopics,
      ...s.decisions,
      ...s.problemsSolved,
      ...s.userTags,
      s.observationType,
    ];
    const tokens = this.extractTerms(fields.join(' '));
    for (const term of tokens) {
      const set = this.index.get(term);
      if (!set) continue;
      set.delete(s.id);
      if (set.size === 0) this.index.delete(term);
    }
    this.termStats.delete(s.id);
  }

  /** Lazily fetch (and cache) the memoised term stats for a session. */
  private statsFor(s: CompressedSession): SessionTermStats {
    let st = this.termStats.get(s.id);
    if (!st) {
      st = computeTermStats(s);
      this.termStats.set(s.id, st);
    }
    return st;
  }

  private rebuildIndex(): void {
    this.index.clear();
    this.termStats.clear();
    for (const s of this.db.sessions) this.indexSession(s);
  }

  /**
   * Chunked async index rebuild — avoids blocking the extension host UI thread
   * when restoring a large store (500+ sessions) from backup or globalState.
   */
  private rebuildIndexAsync(): Promise<void> {
    this.index.clear();
    this.termStats.clear();
    const sessions = [...this.db.sessions];
    const CHUNK = 50;
    let i = 0;
    // Yield using a macrotask (setTimeout 0) so the index rebuild doesn't
    // starve the extension host UI thread on large stores. We use setTimeout
    // rather than setImmediate because setImmediate is not available in the
    // VS Code web extension host (browser context).
    return new Promise<void>((resolve) => {
      const step = () => {
        const end = Math.min(i + CHUNK, sessions.length);
        for (; i < end; i++) this.indexSession(sessions[i]);
        if (i < sessions.length) {
          setTimeout(step, 0);
        } else {
          resolve();
        }
      };
      setTimeout(step, 0);
    });
  }

  private extractTerms(text: string): Set<string> {
    return sharedExtractTerms(text);
  }

  private async persist(): Promise<void> {
    if (this.encryptionLockedOut) return; // never clobber an unreadable encrypted store
    try {
      await this.writeBackup(this.db);
    } catch (err) {
      console.warn('[GHCP-MEM] backup failed:', err);
    }
    await this.writeGlobalState();
    // Best-effort mirror to ~/.ghcp-mem/sessions.json so the standalone
    // MCP server (used by Cursor/Cline/Windsurf) can read our store.
    // Debounced (see scheduleDiskSync) so a burst of writes coalesces into a
    // single full-DB serialize; globalState above already captured the change
    // for crash recovery, so the mirror can lag a few hundred ms safely.
    this.scheduleDiskSync();
    this.onChangeEmitter.fire();
  }

  /**
   * Coalesce disk mirror writes. Marks the mirror dirty and (re)arms a short
   * debounce timer; the actual serialize+write runs once the burst settles.
   */
  private scheduleDiskSync(delayMs = ContextStore.DISK_DEBOUNCE_MS): void {
    this.diskDirty = true;
    if (this.diskFlushTimer) return;
    this.diskFlushTimer = setTimeout(() => {
      this.diskFlushTimer = undefined;
      this.flushDiskSync();
    }, delayMs);
    // Don't keep the event loop (or test process) alive just for the mirror.
    (this.diskFlushTimer as { unref?: () => void }).unref?.();
  }

  /** Enqueue the actual disk mirror if it is dirty. Returns the write promise. */
  private flushDiskSync(): Promise<void> {
    if (!this.diskDirty) return this.syncQueue;
    this.diskDirty = false;
    return this.enqueueMirror(() => this.syncToDisk());
  }

  /** Every shared-store read and write runs here, one at a time. */
  private enqueueMirror(task: () => Promise<void>): Promise<void> {
    this.syncQueue = this.syncQueue.then(task).catch(() => {});
    return this.syncQueue;
  }

  /**
   * Force any pending debounced disk mirror out immediately and await it.
   * Used by flush() and dispose() so the mirror is never left stale at a
   * checkpoint the caller explicitly asked to durably persist.
   */
  async flushDiskNow(): Promise<void> {
    if (this.diskFlushTimer) {
      clearTimeout(this.diskFlushTimer);
      this.diskFlushTimer = undefined;
    }
    await this.flushDiskSync();
  }

  /**
   * Public flush — for callers that have mutated session fields in place and
   * need those mutations persisted without triggering every other write-side
   * effect on the hot path.
   *
   * Added in v1.11.0 for the weekly janitor. Before v1.11.0 the janitor wrote
   * `session.qualityScore = q.score` in a loop and the comment honestly said
   * "persisted on next mutation or prune" — but if a session's score drifted
   * within the floor (still below, still flagged) no flag flip happened and
   * the assignment was lost on next reload. Every weekly pass therefore
   * re-scored from scratch. Now the janitor calls `flush()` once after the
   * loop and the rescored values survive.
   */
  async flush(): Promise<void> {
    await this.persist();
    await this.flushDiskNow();
  }

  /**
   * Commit the store to the shared store file. Runs through `enqueueMirror`. A busy
   * lock or an I/O failure keeps the mirror dirty and retries later.
   */
  private async syncToDisk(): Promise<void> {
    try {
      await this.reconcileMirror(true);
      this.mirrorWarned = false;
    } catch (err) {
      if (!this.mirrorWarned) console.warn('[GHCP-MEM] shared store sync deferred; retrying:', err);
      this.mirrorWarned = true;
      this.scheduleDiskSync(MIRROR_RETRY_MS);
    }
  }

  /**
   * Absorb changes other writers made to the shared store file (the MCP server,
   * the CI seeder, another VS Code window). Called at activation and before any
   * operation that replaces the whole store.
   */
  async pullExternal(): Promise<void> {
    if (!this.mirrorFile) return;
    await this.enqueueMirror(async () => {
      try {
        await this.reconcileMirror(false);
      } catch (err) {
        console.warn('[GHCP-MEM] could not read the shared store:', err);
        this.scheduleDiskSync(MIRROR_RETRY_MS);
      }
    });
  }

  /**
   * Under the store lock: absorb what other writers changed, then (for a sync)
   * commit the merged state. A pull leaves the file untouched.
   */
  private async reconcileMirror(write: boolean): Promise<void> {
    const file = this.mirrorFile;
    if (!file || this.encryptionLockedOut) return;
    await withFileLock(
      file,
      async () => {
        const external = await readStoreFile(file, this.encryption?.key);
        if (external.status === 'unreadable') {
          // Content this key cannot read or merge is kept before it is replaced.
          if (write) {
            const preserved = await preserveUnmergeableMirror(
              external.raw,
              join(dirname(file), 'backups'),
            );
            console.warn(`[GHCP-MEM] shared store was unreadable with this key; kept ${preserved}`);
          }
        } else if (external.status === 'ok' && external.sha !== this.lastMirrorSha) {
          const report = mergeInto(this.db, external.db);
          if (report.changed) await this.applyMerge(report);
          if (!write) {
            // The file's content is now part of this store, so the next sync need not merge it again.
            this.lastMirrorSha = external.sha;
            if (report.changed) this.scheduleDiskSync();
          }
        }
        if (write) {
          const payload = this.serializeDbString();
          await writeStoreFileAtomic(file, payload);
          this.lastMirrorSha = storeSha(payload);
        }
      },
      { waitMs: MIRROR_LOCK_WAIT_MS },
    );
  }

  /** Apply another writer's changes to the live index, global state and open views. */
  private async applyMerge(report: MergeReport): Promise<void> {
    for (const s of report.removed) this.removeFromIndex(s);
    for (const s of report.added) this.indexSession(s);
    if (report.added.length > 0) this.db.sessions.sort((a, b) => a.startTime - b.startTime);
    this.db.lastUpdated = Date.now();
    await this.writeGlobalState();
    this.onChangeEmitter.fire();
  }

  /** Ids deleted here or by another writer. Imports and restores consult this so deletions stay deleted. */
  getTombstones(): SessionTombstone[] {
    return [...(this.db.tombstones ?? [])];
  }

  /** Rotating backup: keeps the last MAX_BACKUPS JSON snapshots in globalStorageUri. */
  private async writeBackup(db: ContextDatabase): Promise<void> {
    if (!this.backupDir) return;
    // Throttle: writing a full backup on every addSession/tag/delete causes
    // unnecessary disk churn and serializes the entire DB each time. One
    // snapshot every BACKUP_MIN_INTERVAL_MS is sufficient for crash recovery.
    const nowTs = Date.now();
    if (nowTs - this.lastBackupAt < BACKUP_MIN_INTERVAL_MS) return;
    this.lastBackupAt = nowTs;
    try {
      await vscode.workspace.fs.createDirectory(this.backupDir);
      const now = new Date();
      const stamp = now.toISOString().replace(/[:.]/g, '-');
      const file = vscode.Uri.joinPath(this.backupDir, `ghcp-mem-${stamp}.json`);
      await vscode.workspace.fs.writeFile(file, Buffer.from(this.serializeDbString(db), 'utf-8'));
      // Prune old backups
      const entries = await vscode.workspace.fs.readDirectory(this.backupDir);
      const backups = entries
        .filter(([n]) => n.startsWith('ghcp-mem-') && n.endsWith('.json'))
        .map(([n]) => n)
        .sort();
      while (backups.length > MAX_BACKUPS) {
        const oldest = backups.shift()!;
        try {
          await vscode.workspace.fs.delete(vscode.Uri.joinPath(this.backupDir, oldest));
        } catch {
          // ignore
        }
      }
    } catch {
      // Non-fatal
    }
  }

  /** List available backups (newest first). */
  async listBackups(): Promise<{ name: string; uri: vscode.Uri }[]> {
    if (!this.backupDir) return [];
    try {
      const entries = await vscode.workspace.fs.readDirectory(this.backupDir);
      return entries
        .filter(([n]) => n.startsWith('ghcp-mem-') && n.endsWith('.json'))
        .map(([n]) => ({ name: n, uri: vscode.Uri.joinPath(this.backupDir!, n) }))
        .sort((a, b) => b.name.localeCompare(a.name));
    } catch {
      return [];
    }
  }

  /** Restore the database from a backup file. Replaces current contents. */
  async restoreFromBackup(uri: vscode.Uri): Promise<number> {
    const bytes = await vscode.workspace.fs.readFile(uri);
    // Backups written since v1.16.0 may be encrypted envelopes.
    const parsed = this.parseSerializedDb(Buffer.from(bytes).toString('utf-8'));
    if (!parsed || !Array.isArray(parsed.sessions)) {
      throw new Error(
        'Invalid backup file (or an encrypted backup without the matching key — check ghcpMem.storageEncryption)',
      );
    }
    // Re-run redaction on restore — consistent with importFromJson and importPack.
    const r = (txt: string) => redact(txt, { redactSecrets: true, honorPrivateTags: true }).text;
    const sanitized = parsed.sessions.map(
      (s): CompressedSession => ({
        ...s,
        summary: r(s.summary),
        decisions: (s.decisions ?? []).map(r),
        problemsSolved: (s.problemsSolved ?? []).map(r),
        keyTopics: (s.keyTopics ?? []).map(r),
      }),
    );
    await this.pullExternal();
    const restoredIds = new Set(sanitized.map((s) => s.id));
    const replaced: ContextDatabase = {
      version: DB_VERSION,
      sessions: sanitized,
      lastUpdated: Date.now(),
      tombstones: this.getTombstones(),
    };
    recordTombstones(
      replaced,
      this.db.sessions.filter((s) => !restoredIds.has(s.id)).map((s) => s.id),
    );
    forgetTombstones(replaced, restoredIds);
    this.db = replaced;
    await this.rebuildIndexAsync();
    await this.writeGlobalState();
    this.scheduleDiskSync();
    this.onChangeEmitter.fire();
    return this.db.sessions.length;
  }

  dispose(): void {
    if (this.diskFlushTimer) {
      clearTimeout(this.diskFlushTimer);
      this.diskFlushTimer = undefined;
    }
    // Force any pending disk mirror out so a close mid-debounce doesn't lose
    // the last write from the ~/.ghcp-mem mirror (globalState already has it).
    void this.flushDiskSync();
    this.onChangeEmitter.dispose();
  }
}
