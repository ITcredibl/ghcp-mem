import * as vscode from 'vscode';
import { createHash } from 'crypto';

export interface SessionEvent {
  timestamp: number;
  type: EventType;
  data: EventData;
}

export type EventType =
  | 'file_edit'
  | 'file_open'
  | 'file_close'
  | 'file_create'
  | 'file_delete'
  | 'file_rename'
  | 'terminal_command'
  | 'diagnostic_change'
  | 'git_operation'
  | 'debug_session'
  | 'task_run';

export interface FileEditData {
  filePath: string;
  languageId: string;
  changeCount: number;
  linesAdded: number;
  linesRemoved: number;
  snippet: string;
  /**
   * Content hash of the file's text *after* the edit batch was applied.
   * Used by the validator's SHA-grounding pass to tell whether the file
   * still contains the version we summarised, or whether it has drifted
   * (or been deleted) since capture. Optional for backward compat with
   * sessions captured before the grounding layer landed.
   */
  contentHash?: string;
  /**
   * Stable LSP-anchored symbol identifier for the dominant edited range,
   * in the form `"<workspaceRelativePath>#<symbolName>"` (e.g.
   * `"src/auth.ts#hashPassword"`). Captured via the
   * `vscode.executeDocumentSymbolProvider` command at flush time.
   *
   * Lets evidence survive line-number drift — the validator can re-resolve
   * the symbol in the current file even after refactors that move it
   * up or down the file. Optional: legacy sessions and non-symbol-aware
   * languages (plain text, etc.) lack this field.
   */
  symbolId?: string;
}

export interface FileLifecycleData {
  filePath: string;
  languageId?: string;
  oldPath?: string;
}

export interface TerminalData {
  command: string;
  exitCode?: number;
}

export interface DiagnosticData {
  filePath: string;
  errorCount: number;
  warningCount: number;
  topMessages: string[];
}

export interface GitOperationData {
  operation: string;
  detail: string;
}

export interface DebugSessionData {
  name: string;
  type: string;
  action: 'start' | 'stop';
}

export interface TaskRunData {
  name: string;
  source: string;
  exitCode?: number;
}

export type EventData =
  | FileEditData
  | FileLifecycleData
  | TerminalData
  | DiagnosticData
  | GitOperationData
  | DebugSessionData
  | TaskRunData;

/**
 * Observation types — auto-classified by the LM compressor.
 * Inspired by claude-mem's typed observations but derived, not manually tagged.
 */
export type ObservationType =
  | 'feature'
  | 'bugfix'
  | 'refactor'
  | 'docs'
  | 'test'
  | 'chore'
  | 'research'
  | 'config'
  | 'security'
  | 'deployment'
  | 'infra'
  | 'unknown';

/**
 * A single piece of grounded evidence linking a compressed claim back to the
 * raw observations that produced it. Required for every decision/problem the
 * compressor emits — claims without evidence are dropped at write time.
 *
 * Evidence is intentionally narrow: it carries just enough information for
 * the validator to re-verify the claim against the current workspace, and
 * for the UI to render a clickable provenance link. We do NOT store the raw
 * snippet here — that would defeat redaction and bloat the store. Instead
 * we store the file path, an optional content hash (so we can detect drift),
 * the optional line range that was touched, and the originating event index.
 */
export interface Evidence {
  kind:
    | 'file_edit'
    | 'file_create'
    | 'file_delete'
    | 'file_rename'
    | 'diagnostic'
    | 'terminal'
    | 'git'
    | 'task'
    | 'debug';
  /** Workspace-relative file path the evidence refers to, when applicable. */
  filePath?: string;
  /**
   * Content hash of `filePath` at capture time. Set when the originating event
   * was a `file_edit` (or `file_create`) that carried a snapshot hash. Lets the
   * validator distinguish `verified` (hash still matches), `drifted` (file
   * exists but hash changed) and `missing` (file is gone).
   */
  fileHash?: string;
  /**
   * Stable LSP symbol identifier — `<filePath>#<symbolName>` — captured at
   * compression time from the dominant `file_edit` event's symbolId. Survives
   * line-number drift across refactors so the validator can keep a symbol
   * pin verified even when its enclosing file has been reformatted.
   */
  symbolId?: string;
  /** Index into the original event log this evidence was derived from. */
  eventIndex?: number;
  /** Capture timestamp (ms epoch) of the originating event. */
  capturedAt?: number;
}

/** Which path produced a CompressedSession — used by the trust scorer. */
export type CompressorMode = 'lm' | 'fallback';

/** Snapshot of the user's current Azure control-plane context at capture time. */
export interface AzureContextMeta {
  subscriptionId?: string;
  subscriptionName?: string;
  tenantId?: string;
  resourceGroup?: string;
  defaultLocation?: string;
  resourceIds?: string[];
  subsystems?: string[];
  capturedAt?: string;
  notes?: string;
}

/**
 * Where a memory sits in the engineering lifecycle (v1.20.0). Memories below
 * `merged` are only presumed valid on the branch they were captured on —
 * parallel agents must not inherit speculative decisions across branches.
 */
export type MemoryLifecycle =
  | 'proposed'
  | 'experimental'
  | 'implemented'
  | 'verified'
  | 'merged'
  | 'deployed'
  | 'deprecated'
  | 'reverted';

/** Governance scope levels, broadest to narrowest (v1.20.0). */
export type MemoryScopeLevel =
  | 'organization'
  | 'team'
  | 'repository'
  | 'branch'
  | 'user'
  | 'task'
  | 'agent';

/**
 * A recorded real-world result of a remembered decision (v1.20.0). Outcomes
 * turn "we decided X" into "X worked / did not work" — they never overwrite
 * the original decision, they annotate it.
 */
export interface MemoryOutcome {
  status: 'improved' | 'regressed' | 'neutral' | 'unknown';
  observedAt: number;
  /** Index into `decisions` this outcome evaluates; omitted = whole session. */
  decisionIndex?: number;
  /** Redacted free-form observations ("duplicate processing -91%"). */
  observations: string[];
  /** Attributed reporter in `kind:name` form (see ./memoryScope). */
  reportedBy?: string;
  /**
   * RECEIVER-owned flag (v1.21.2): stamped by THIS machine at sync import,
   * stripped at export. Imported outcomes stay useful as historical evidence
   * but never count as local corroboration — a timestamp supplied by another
   * machine cannot establish local origin (independent review, v1.21.1).
   */
  imported?: true;
}

export interface CompressedSession {
  checkpoint?: import('./agentCheckpoint').AgentCheckpoint;
  id: string;
  workspaceId: string;
  workspaceName: string;
  startTime: number;
  endTime: number;
  summary: string;
  observationType: ObservationType;
  keyFiles: string[];
  keyTopics: string[];
  decisions: string[];
  problemsSolved: string[];
  rawEventCount: number;
  /**
   * Distinct files with actual edit events in this session (v1.26.0).
   * Lets quality/confidence scoring tell a working session from a passive one
   * (tab closes, a lone git-status check). Undefined on pre-v1.26 sessions —
   * treated as unknown, never as zero.
   */
  editedFileCount?: number;
  userTags: string[];
  redactionCount: number;
  /** SHA-256 of semantic content (summary + keyFiles + decisions + topics) — used for dedup. */
  contentHash?: string;
  /** Optional embedding vector (if the vscode.lm embeddings API is available at capture time). */
  embedding?: number[];
  /**
   * Provenance of `embedding` (v1.23.0, RET-002): canonical provider id,
   * dimensions, and the contentHash at embed time. A vector whose meta does
   * not match the ACTIVE provider/dims/content is never compared — it reads
   * as absent (controlled fallback) and is queued for re-embedding. Legacy
   * vectors without meta are treated the same way.
   */
  embeddingMeta?: { provider: string; dims: number; contentHash?: string };
  /** Optional Azure context snapshot — set when the session touched Azure-related files/commands. */
  azureContext?: AzureContextMeta;
  /**
   * Stable repo-scope identifier (see {@link './repoScope'.getRepoScope}).
   * When present, retrieval can be partitioned per-repo — mirrors GitHub
   * agentic memory's repository-scoped guarantee, but resolved locally.
   */
  repoScope?: string;
  /** Human-readable label for the repo scope (e.g. "github.com/foo/bar"). */
  repoScopeLabel?: string;
  /** Git branch name at time of session capture (e.g. "feat/auth", "main"). */
  branchName?: string;
  /**
   * When this session ENTERED the store, for rows whose startTime/endTime
   * deliberately reflect historical events rather than capture time —
   * git-history seeds (v1.14) and imported memory packs. Age-based retention
   * uses `max(endTime, importedAt)`: without this, a seeded session dated
   * 2 years ago was culled by the startup retention pass on the very next
   * VS Code reload, silently deleting the just-seeded memory (found by the
   * bench-real harness, v1.15.0). Live-captured sessions never set it —
   * their endTime IS their store-entry time.
   */
  importedAt?: number;
  /**
   * Parallel array to `decisions` — `decisionEvidence[i]` is the evidence list
   * for `decisions[i]`. Length always matches `decisions.length` when set.
   * Sessions captured before the grounding layer landed will not have this.
   */
  decisionEvidence?: Evidence[][];
  /**
   * Parallel array to `problemsSolved` — `problemEvidence[i]` is the evidence
   * for `problemsSolved[i]`. Same shape and backward-compat semantics as
   * `decisionEvidence`.
   */
  problemEvidence?: Evidence[][];
  /**
   * Map of workspace-relative file path → content hash captured at compression
   * time. The validator compares each entry against the current file content
   * to classify the session as `verified` / `drifted` / `broken`.
   */
  keyFileHashes?: Record<string, string>;
  /**
   * `true` iff the compressor's event log exceeded its budget and had to drop
   * events. Subtracts from the per-session confidence score. The reservoir
   * sampler tries hard to avoid this for high-signal event types but may still
   * drop low-signal noise on very long sessions.
   */
  eventLogTruncated?: boolean;
  /**
   * Which compression path produced this session. `'fallback'` is the
   * heuristic path used when the LM was unavailable or its JSON failed to
   * parse — such sessions get a lower base confidence.
   */
  compressorMode?: CompressorMode;
  /**
   * Trust score in [0, 1] derived from evidence breadth, redaction noise,
   * compressor mode and truncation. Renderers should display this with a
   * confidence badge so callers can discount low-confidence memories.
   * Undefined on legacy sessions — treat as ~0.5 (neutral) for ranking.
   */
  confidence?: number;
  /**
   * ID of an older session that this one supersedes. Set by the
   * `/supersede` command or the `setSupersedes` ContextStore mutator.
   * The store keeps both rows so the audit trail survives; retrieval
   * down-ranks superseded rows so they don't drown the current decision.
   */
  supersedes?: string;
  /**
   * Set on the OLDER session when a newer one supersedes it. Mirrors
   * `supersedes` so retrieval can detect supersession from either side.
   */
  supersededBy?: string;
  /**
   * `true` when the developer explicitly retracted this session via the
   * `/retract` command. Retracted sessions are excluded from retrieval,
   * injection, and exports — but kept on disk for audit and undo.
   */
  retracted?: boolean;
  /** Optional reason captured at retraction time (free-form, redacted). */
  retractedReason?: string;
  /**
   * ID of the original session this row corrects. Set by `/correct`,
   * which creates a new session with the corrected text and links it
   * back to its parent. Retrieval still surfaces the original (with a
   * "see correction X" hint) so historical context is preserved.
   */
  correctionOf?: string;
  /**
   * Local reinforcement-learning counters. Every successful retrieval bumps
   * `retrieved`; explicit `/accept` and `/reject` chat commands let the
   * developer mark a memory as actually useful (or not). The search ranker
   * uses `log(1+retrieved)` as a reinforcement signal and applies a small
   * penalty when `rejected` dominates `accepted`.
   *
   * All counters are local — no telemetry leaves the machine.
   */
  usage?: {
    retrieved: number;
    lastRetrievedAt: number;
    accepted: number;
    rejected: number;
    lastInteractionAt?: number;
  };
  /** Heuristic ingestion quality score in [0,1] (see ./quality). */
  qualityScore?: number;
  /**
   * Marked when scoreSessionQuality fell below `ghcpMem.qualityFloor`.
   * Kept on disk for audit but excluded from startup injection.
   */
  lowQuality?: boolean;
  /**
   * Engineering-lifecycle state (v1.20.0). Unset on legacy sessions — they
   * keep pre-1.20 behavior (valid everywhere). See ./lifecycle for the
   * transition rules and branch-validity semantics.
   */
  lifecycle?: MemoryLifecycle;
  /** Epoch ms when `lifecycle` was last set. Writers resolve conflicting lifecycle values by this stamp. */
  lifecycleAt?: number;
  /** Governance scope of this memory (v1.20.0). Unset = repository. */
  scopeLevel?: MemoryScopeLevel;
  /**
   * Attributed author in `kind:name` form, e.g. `human:seyi`,
   * `claude:reviewer`, `agent:security-review` (v1.20.0). Validated by
   * ./memoryScope; agent-scoped memories are only served back to their author.
   */
  author?: string;
  /** Observed real-world results of this session's decisions (v1.20.0). */
  outcomes?: MemoryOutcome[];
  /**
   * Where this memory entered THIS machine's store (v1.21.0). Absent = locally
   * captured/verified on this machine. 'team' = ingested from a git-backed
   * sync bundle or clear chunk — validated by a teammate, not yet corroborated
   * by local diagnostics, so ranking applies an origin trust discount until
   * local signals (outcomes, acceptance) speak.
   */
  origin?: 'team';
}

/** A removed session id. See {@link ContextDatabase.tombstones}. */
export interface SessionTombstone {
  id: string;
  deletedAt: number;
}

export interface ContextDatabase {
  version: number;
  sessions: CompressedSession[];
  lastUpdated: number;
  /**
   * One-shot trust-model migration marker (v1.22.0, TRUST-001). When absent,
   * the store predates receiver-owned trust: team-origin rows may carry a
   * sender's usage counters and unflagged outcomes that would read as local
   * corroboration. Migration conservatively re-stamps them ONCE; the marker
   * prevents re-runs from destroying genuinely local post-migration feedback.
   */
  trustMigrationV?: number;
  /**
   * Deletions every writer must honour (see storeMerge.ts). A tombstoned id is
   * removed wherever it appears, so a stale copy cannot bring it back.
   */
  tombstones?: SessionTombstone[];
  /** Optional free-form observations seeded from CI/CD pipelines. */
  observations?: Array<{
    id: string;
    text: string;
    seedLabel: string;
    capturedAt: string;
    redactionCount: number;
  }>;
  /**
   * Consolidated semantic + procedural memory derived from the episodic
   * sessions (see {@link './lessons'}). Maintained by the janitor and the
   * hot-path "remember this" write path; surfaced in startup injection so the
   * agent sees durable project knowledge, not just raw session logs.
   */
  lessons?: import('./lessons').Lesson[];
}

/**
 * Compute a stable content hash from a session's semantic payload.
 * Exported so tests and the compressor can both use it.
 */
export function computeContentHash(input: {
  summary: string;
  keyFiles: string[];
  keyTopics: string[];
  decisions: string[];
  problemsSolved: string[];
}): string {
  const material = JSON.stringify({
    s: input.summary.trim(),
    f: [...input.keyFiles].sort(),
    t: [...input.keyTopics].sort(),
    d: [...input.decisions].sort(),
    p: [...input.problemsSolved].sort(),
  });
  return createHash('sha256').update(material).digest('hex');
}

/** Retrieval / storage scope — mirrors GitHub agentic memory's repo-scoping. */
export type MemoryScope = 'user' | 'workspace' | 'repo';

export interface PluginConfig {
  enabled: boolean;
  compressionIntervalMinutes: number;
  compressionMode: 'auto' | 'local';
  compressionModelFamily: string;
  maxStoredSessions: number;
  /** Soft cap on the on-disk size of ~/.ghcp-mem/sessions.json (MB). */
  maxStoreSizeMB: number;
  retentionDays: number;
  captureFileEdits: boolean;
  /**
   * Terminal-capture policy (v1.13.0+ enum).
   *  - 'off': don't capture terminal commands at all.
   *  - 'metadata-only': capture only the command verb (e.g. `az ...`, `git ...`,
   *    `npm ...`) with all arguments stripped. Enterprise-safe default.
   *  - 'full': capture the entire command line (pre-v1.13 behavior).
   * Booleans accepted for back-compat: true → 'full', false → 'off'.
   */
  captureTerminalCommands: 'off' | 'metadata-only' | 'full';
  captureDiagnostics: boolean;
  captureGitOps: boolean;
  contextRetrievalCount: number;
  redactSecrets: boolean;
  honorPrivateTags: boolean;
  detectHighEntropySecrets: boolean;
  localEmbeddings: boolean;
  excludeGlobs: string[];
  autoInjectStartupContext: boolean;
  /** Also write CLAUDE.md and .cursor/rules; only applies while autoInjectStartupContext is on. */
  crossEditorContextFiles: boolean;
  /** Let the registered MCP server read across repositories; off pins it to this workspace. */
  mcpCrossRepoRecall: boolean;
  startupContextSessionCount: number;
  /**
   * Which prior sessions the startup block shows: only those that share a term with
   * the current task (default), the most recent ones, or none. Rules and lessons
   * are unaffected.
   */
  startupEpisodicMode: 'relevant' | 'recent' | 'off';
  startupContextTokenBudget: number;
  /** Inject team-shared project rules from .github/memory/rules.md into every session. */
  projectRules: boolean;
  /** Retrieval scope. 'user' = cross-workspace, 'workspace' = current folder, 'repo' = current git repo. */
  scope: MemoryScope;
  /**
   * User-tag allow-list whose sessions are always included in startup
   * context and retrieval, regardless of scope. The escape hatch for
   * cross-repo org-level knowledge (coding standards, naming, WAF, etc.).
   */
  globalTags: string[];
  /** Sessions scoring below this on the heuristic quality gate are flagged lowQuality and excluded from injection. */
  qualityFloor: number;
  /** Filter out sessions whose key files no longer exist in the current workspace. */
  validateAgainstCodebase: boolean;
  /** Sessions with freshness below this value are dropped from retrieval (0–1). */
  freshnessFloor: number;
  /** GitHub agentic-memory-compatible mode: force retentionDays=28 + repo scope. */
  githubCompatibleMode: boolean;
  /** Lock down capture and export to a redacted-only, read-mostly enterprise posture. */
  enterpriseMode: boolean;
  /** Enterprise approval to send captured text to a language model (see modelEgressAllowed). */
  allowModelEgress: boolean;
  /** Enterprise approval to export OpenTelemetry metadata (see telemetryExportAllowed). */
  allowTelemetryExport: boolean;
  /** Persist raw code snippets in captured edits. Disabled in enterprise mode. */
  captureCodeSnippets: boolean;
  /** Allow the extension-side MCP tools that mutate or export memory. */
  allowMcpWriteAccess: boolean;
  /** Allow team export and pack export flows. */
  allowTeamExport: boolean;
  /** Require an explicit preview before a compressed session is persisted. */
  previewBeforePersist: boolean;
  /** Remote policy URL whose JSON redaction rules are appended after built-ins. */
  policySource?: string;
  /**
   * How many seconds of editor inactivity must pass before an idle-triggered
   * compression fires. Set to 0 to rely only on the interval timer.
   */
  idleTimeoutSeconds: number;
  /** User-defined regex redaction rules applied after the built-in 26-rule set. */
  customRedactionRules: CustomRedactionRule[];
  /**
   * Phase 5 NER-lite: plain-string organisation/project/codename entities to
   * scrub from captured text. Each entry is treated as a literal,
   * case-insensitive, word-boundary-anchored regex. Use for terms that
   * don't match any built-in pattern (e.g. internal product names,
   * customer codenames, deal IDs).
   */
  customSensitiveEntities: string[];
  /**
   * Redact cloud identifiers (Azure subscriptionId / tenantId / resourceGroup
   * paths, AWS account IDs, GCP project IDs) anywhere they appear in captured
   * text. v1.13.0+. Default true — these aren't passwords, but they ARE
   * sensitive operational data for enterprise users.
   */
  redactCloudIdentifiers: boolean;
  /**
   * How much of the auto-captured Azure control-plane context to preserve.
   * v1.13.0+. Default 'summary-only'. See package.json schema for full
   * semantics; honored at capture time by `src/azureContext.ts`.
   */
  preserveCloudContextLevel: 'full' | 'summary-only' | 'none';
  /**
   * Pre-persist quality gate. Captured sessions with score < this floor are
   * dropped BEFORE they hit disk — distinct from the injection-time
   * `qualityFloor` which only excludes from injection. v1.13.0+. Default 0.
   */
  qualityPersistFloor: number;
  /**
   * Encryption-at-rest for the memory store (v1.16.0).
   *  - 'off': plaintext (pre-v1.16 behavior).
   *  - 'os-keychain': random 256-bit key held in VS Code SecretStorage
   *    (OS keychain–backed); zero prompts after first enable.
   *  - 'passphrase': scrypt-derived key; prompted once per VS Code session.
   * Covers globalState payload, ~/.ghcp-mem/sessions.json, and backups
   * with AES-256-GCM envelopes.
   */
  storageEncryption: 'off' | 'os-keychain' | 'passphrase';
  /**
   * OpenTelemetry export bridge (v1.13.0+). Outbound-only, fire-and-forget:
   * when GHCP-MEM answers a query from local memory it exports a token-savings
   * span to an OTLP/HTTP endpoint using gen_ai semantic conventions. Honors
   * the no-ports / no-daemon constraint — the extension never opens a listener,
   * it only POSTs to a collector you already run. Default disabled.
   */
  otel: OtelConfig;
}

/** Outbound OpenTelemetry (OTLP/HTTP) export settings. v1.13.0+. */
export interface OtelConfig {
  /** Master switch. When false, `emitSavedQuery` is a no-op (zero network I/O). */
  enabled: boolean;
  /**
   * OTLP/HTTP base endpoint, e.g. `http://localhost:4318`. Spans are POSTed to
   * `${endpoint}/v1/traces`. Empty string disables export even if `enabled`.
   */
  endpoint: string;
  /**
   * Attach the (redacted) query text as a span attribute. Off by default —
   * only token counts and operation names are exported. Forced off in
   * enterprise mode regardless of this setting.
   */
  captureContent: boolean;
  /** Optional headers (e.g. auth) sent with every OTLP POST. */
  headers: Record<string, string>;
}

/** A user-defined redaction rule injected via `ghcpMem.customRedactionRules`. */
export interface CustomRedactionRule {
  /** Human-readable label shown in audit output. */
  name: string;
  /** JavaScript regex source string (no delimiters, e.g. "MY_SECRET_[A-Z0-9]{20}"). */
  pattern: string;
  /** Replacement string. Defaults to "[REDACTED:custom]". */
  replacement?: string;
  /** Regex flags. Defaults to "g". */
  flags?: string;
}

/** Clamp a number to a closed interval; NaN/non-finite falls back to `fallback`. */
function clampNum(raw: unknown, lo: number, hi: number, fallback: number): number {
  const n = typeof raw === 'number' && Number.isFinite(raw) ? raw : fallback;
  return Math.max(lo, Math.min(hi, n));
}

export function getConfig(): PluginConfig {
  const cfg = vscode.workspace.getConfiguration('ghcpMem');
  const githubCompatibleMode = cfg.get('githubCompatibleMode', false);
  // Default 'repo' so memories don't leak across projects when opening a new
  // workspace. Users who genuinely want cross-repo retrieval can opt back to
  // 'user' or 'workspace'.
  const scope = cfg.get<MemoryScope>('scope', 'repo');
  return {
    enabled: cfg.get('enabled', true),
    compressionIntervalMinutes: cfg.get('compressionIntervalMinutes', 15),
    compressionMode: resolveCompressionMode(
      cfg.get<string>('compressionMode', 'auto'),
      cfg.get('enterpriseMode', false),
      cfg.get('allowModelEgress', false),
    ),
    compressionModelFamily: cfg.get('compressionModelFamily', ''),
    maxStoredSessions: cfg.get('maxStoredSessions', 50),
    maxStoreSizeMB: cfg.get('maxStoreSizeMB', 25),
    // GitHub-compatible mode pins retention to 28 days like Copilot agentic memory.
    retentionDays: githubCompatibleMode ? 28 : cfg.get('retentionDays', 90),
    captureFileEdits: cfg.get('captureFileEdits', true),
    captureTerminalCommands: resolveCaptureTerminalMode(
      cfg.get<unknown>('captureTerminalCommands', 'metadata-only'),
      cfg.get('enterpriseMode', false),
    ),
    captureDiagnostics: cfg.get('captureDiagnostics', true),
    captureGitOps: cfg.get('captureGitOps', true),
    contextRetrievalCount: cfg.get('contextRetrievalCount', 5),
    redactSecrets: cfg.get('redactSecrets', true),
    honorPrivateTags: cfg.get('honorPrivateTags', true),
    detectHighEntropySecrets: cfg.get('detectHighEntropySecrets', true),
    localEmbeddings: cfg.get('localEmbeddings', true),
    excludeGlobs: cfg.get('excludeGlobs', []),
    autoInjectStartupContext: cfg.get('autoInjectStartupContext', true),
    crossEditorContextFiles: cfg.get('crossEditorContextFiles', true),
    mcpCrossRepoRecall: cfg.get('mcpCrossRepoRecall', false),
    startupContextSessionCount: clampNum(cfg.get('startupContextSessionCount', 3), 1, 20, 3),
    startupEpisodicMode: normalizeEpisodicMode(cfg.get<string>('startupEpisodicMode', 'relevant')),
    startupContextTokenBudget: clampNum(
      cfg.get('startupContextTokenBudget', 1800),
      512,
      32000,
      1800,
    ),
    projectRules: cfg.get('projectRules', true),
    scope: githubCompatibleMode ? 'repo' : scope,
    globalTags: normalizeGlobalTags(cfg.get<string[]>('globalTags', ['global'])),
    qualityFloor: clampNum(cfg.get('qualityFloor', 0.3), 0, 1, 0.3),
    validateAgainstCodebase: cfg.get('validateAgainstCodebase', true),
    // Clamp to [0, 1] regardless of what the user types in settings.json.
    // package.json declares min/max for the UI, but raw JSON edits can bypass that.
    freshnessFloor: clampNum(cfg.get('freshnessFloor', 0.25), 0, 1, 0.25),
    githubCompatibleMode,
    enterpriseMode: cfg.get('enterpriseMode', false),
    allowModelEgress: cfg.get('allowModelEgress', false),
    allowTelemetryExport: cfg.get('allowTelemetryExport', false),
    captureCodeSnippets: cfg.get('captureCodeSnippets', true) && !cfg.get('enterpriseMode', false),
    // Default `false` (v1.6.1+): MCP is read-only out of the box. Write tools
    // (memory-store/delete/correct/retract/supersede) require opt-in. This is
    // the enterprise-safe posture; flipping to `true` is a deliberate choice.
    allowMcpWriteAccess: cfg.get('allowMcpWriteAccess', false) && !cfg.get('enterpriseMode', false),
    allowTeamExport: cfg.get('allowTeamExport', true) && !cfg.get('enterpriseMode', false),
    previewBeforePersist:
      cfg.get('previewBeforePersist', false) || cfg.get('enterpriseMode', false),
    policySource: normalizeOptionalString(cfg.get<string | undefined>('policySource', undefined)),
    idleTimeoutSeconds: clampNum(cfg.get('idleTimeoutSeconds', 30), 0, 300, 30),
    customRedactionRules: cfg.get<CustomRedactionRule[]>('customRedactionRules', []),
    customSensitiveEntities: cfg.get<string[]>('customSensitiveEntities', []),
    // v1.13.0: cloud-identifier redaction is on by default. Enterprise mode
    // forces it on regardless of user setting (defense in depth).
    redactCloudIdentifiers:
      cfg.get('redactCloudIdentifiers', true) || cfg.get('enterpriseMode', false),
    // v1.13.0: 'summary-only' default redacts subscription/tenant/RG/resource-IDs
    // from the captured Azure context but preserves subsystems + notes. Enterprise
    // mode forces 'none' (don't capture Azure context at all).
    preserveCloudContextLevel: cfg.get('enterpriseMode', false)
      ? 'none'
      : normalizeCloudContextLevel(cfg.get<string>('preserveCloudContextLevel', 'summary-only')),
    // v1.13.0: pre-persist quality floor, default 0 (write everything). Clamped
    // to [0,1] regardless of what's in settings.json — a value > 1 would
    // accidentally drop every capture.
    qualityPersistFloor: clampNum(cfg.get('qualityPersistFloor', 0), 0, 1, 0),
    storageEncryption: resolveStorageEncryption(
      normalizeStorageEncryption(cfg.get<string>('storageEncryption', 'off')),
      cfg.get('enterpriseMode', false),
      cfg.get('enterpriseAllowPlaintext', false),
    ),
    otel: {
      enabled:
        cfg.get('otel.enabled', false) &&
        telemetryExportAllowed(
          cfg.get('enterpriseMode', false),
          cfg.get('allowTelemetryExport', false),
        ),
      endpoint: (normalizeOptionalString(cfg.get<string>('otel.endpoint', '')) ?? '').replace(
        /\/+$/,
        '',
      ),
      // Enterprise mode forces content off (defense in depth) — export counts,
      // never (even redacted) query text, when locked down.
      captureContent: cfg.get('otel.captureContent', false) && !cfg.get('enterpriseMode', false),
      headers: cfg.get<Record<string, string>>('otel.headers', {}),
    },
  };
}

/**
 * Back-compat resolver for `ghcpMem.captureTerminalCommands`. v1.13.0 turned
 * the boolean into a 3-state enum; older settings.json files still pass true /
 * false / undefined and must keep working without breaking on upgrade.
 *
 *   true        → 'full'           (pre-v1.13 default; matches prior capture)
 *   false       → 'off'
 *   'off'       → 'off'
 *   'metadata-only' → 'metadata-only'
 *   'full'      → 'full'
 *   undefined   → 'metadata-only'  (v1.13+ default)
 *   anything else → 'metadata-only' (defensive — schema enforces enum)
 *
 * Enterprise mode forces 'off' regardless of user setting.
 */
export function resolveCaptureTerminalMode(
  raw: unknown,
  enterpriseMode: boolean,
): 'off' | 'metadata-only' | 'full' {
  if (enterpriseMode) return 'off';
  if (raw === true) return 'full';
  if (raw === false) return 'off';
  if (raw === 'off' || raw === 'metadata-only' || raw === 'full') return raw;
  return 'metadata-only';
}

/**
 * Sending captured text to a language model is allowed outside enterprise mode, and
 * inside it only with the explicit approval setting.
 */
export function modelEgressAllowed(enterpriseMode: boolean, allowModelEgress: boolean): boolean {
  return !enterpriseMode || allowModelEgress;
}

/**
 * OpenTelemetry export sends token counts and operation names off the machine, so enterprise
 * mode keeps it off unless the administrator approves it, the same way as model egress.
 */
export function telemetryExportAllowed(
  enterpriseMode: boolean,
  allowTelemetryExport: boolean,
): boolean {
  return !enterpriseMode || allowTelemetryExport;
}

/** Model compression sends captured text to a model, so it stays local unless egress is allowed. */
export function resolveCompressionMode(
  raw: string,
  enterpriseMode: boolean,
  allowModelEgress: boolean,
): 'auto' | 'local' {
  if (raw === 'local') return 'local';
  return modelEgressAllowed(enterpriseMode, allowModelEgress) ? 'auto' : 'local';
}

function normalizeEpisodicMode(raw: string): 'relevant' | 'recent' | 'off' {
  return raw === 'recent' || raw === 'off' ? raw : 'relevant';
}

function normalizeStorageEncryption(raw: unknown): 'off' | 'os-keychain' | 'passphrase' {
  if (raw === 'os-keychain' || raw === 'passphrase') return raw;
  return 'off';
}

/**
 * Enterprise mode encrypts the store at rest unless the admin explicitly
 * opts out (threat-model item R1). Pure so the policy is testable: raw
 * setting 'off' under enterprise mode resolves to 'os-keychain' — zero
 * prompts, key in the OS keychain — and an explicit mode is never changed.
 */
export function resolveStorageEncryption(
  raw: 'off' | 'os-keychain' | 'passphrase',
  enterpriseMode: boolean,
  enterpriseAllowPlaintext: boolean,
): 'off' | 'os-keychain' | 'passphrase' {
  if (raw === 'off' && enterpriseMode && !enterpriseAllowPlaintext) return 'os-keychain';
  return raw;
}

function normalizeCloudContextLevel(raw: unknown): 'full' | 'summary-only' | 'none' {
  if (raw === 'full' || raw === 'summary-only' || raw === 'none') return raw;
  return 'summary-only';
}

function normalizeOptionalString(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

function normalizeGlobalTags(raw: unknown): string[] {
  if (!Array.isArray(raw)) return ['global'];
  const out: string[] = [];
  for (const v of raw) {
    if (typeof v !== 'string') continue;
    const t = v.trim().toLowerCase();
    if (t && !out.includes(t)) out.push(t);
  }
  return out;
}

/**
 * Files the extension itself generates or injects into the workspace.
 * Always excluded from capture regardless of user excludeGlobs — capturing
 * our own output would feed memory back into memory (v1.18.3). Kept in sync
 * with integrityChecker's SENSITIVE_SCAN_TARGETS.
 */
export const GENERATED_MEMORY_FILES: readonly string[] = [
  '.github/instructions/session-memory.instructions.md',
  '.github/memory/rules.md',
  'CLAUDE.md',
  '.cursor/rules/ghcp-mem.mdc',
  '.github/skills/ghcp-mem.skills.md',
];

export function isGeneratedMemoryFile(relPath: string): boolean {
  const p = relPath.replace(/\\/g, '/').toLowerCase();
  return GENERATED_MEMORY_FILES.some((f) => {
    const g = f.toLowerCase();
    // Suffix match handles multi-root workspaces, where asRelativePath
    // prefixes the workspace-folder name.
    return p === g || p.endsWith('/' + g);
  });
}

/** Minimal glob matcher for excludeGlobs. */
export function isPathExcluded(relPath: string, globs: string[]): boolean {
  if (isGeneratedMemoryFile(relPath)) return true;
  if (!globs?.length) return false;
  return globs.some((g) => getCachedGlobRegex(g).test(relPath));
}

// Memoize compiled glob patterns. Called on every captured file event so the
// regex compile cost compounds quickly with default excludeGlobs (5+ patterns).
const GLOB_CACHE = new Map<string, RegExp>();
const GLOB_CACHE_LIMIT = 256;
function getCachedGlobRegex(g: string): RegExp {
  let re = GLOB_CACHE.get(g);
  if (re) return re;
  re = globToRegex(g);
  if (GLOB_CACHE.size >= GLOB_CACHE_LIMIT) GLOB_CACHE.clear();
  GLOB_CACHE.set(g, re);
  return re;
}

export function globToRegex(glob: string): RegExp {
  let re = '^';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        re += '.*';
        i++;
        if (glob[i + 1] === '/') i++;
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else if ('.+^${}()|[]\\'.includes(c)) {
      re += '\\' + c;
    } else {
      re += c;
    }
  }
  re += '$';
  return new RegExp(re);
}
