import * as vscode from 'vscode';
import * as crypto from 'crypto';
import * as path from 'path';
import * as fsSync from 'fs';
import { SessionCapture } from './sessionCapture';
import { ContextCompressor } from './contextCompressor';
import { ContextStore } from './contextStore';
import { ContextProvider } from './contextProvider';
import { matchFilePath } from './pathMatch';
import { serializeRulesFile } from './projectRules';
import { SessionsTreeProvider, TreeNode } from './sessionsView';
import {
  MemorySearchTool,
  MemoryStoreTool,
  MemoryAuditTool,
  MemoryLessonsTool,
} from './memoryTool';
import { getEmbedder, makeLocalEmbedder } from './embeddings';
import {
  downloadNeuralAssets,
  NeuralEmbedder,
  neuralAssetsPresent,
  providerDir,
  providerTotalBytes,
  recommendedProvider,
  semanticDisabledByEnv,
} from './neuralEmbedder';
import { setTokenCounter } from './savings';
import { captureAzureContext, applyPreserveLevel } from './azureContext';
import {
  getConfig,
  CompressedSession,
  AzureContextMeta,
  SessionEvent,
  MemoryLifecycle,
  modelEgressAllowed,
} from './types';
import { TaskDescriptor } from './startupRelevance';
import { externalMcpClientConfig } from './mcpClientConfig';
import { probeMcpServer } from './mcpProbe';
import { scoreSessionQuality } from './quality';
import { runJanitor, runIdleConsolidation } from './janitor';
import { computeHealth, formatHealthMarkdown, fillGlyph } from './health';
import { buildPack, parsePack, importPack, uninstallPack, listInstalledPacks } from './packs';
import { AutosaveTrigger } from './autosave';
import { MemoryTimelinePanel } from './timelinePanel';
import { buildEntityRecord } from './entity';
import { SessionCodeLensProvider } from './sessionCodeLens';
import { refreshPolicyRedactionRules } from './policySource';
import { getRepoScope, getRepoScopeSync } from './repoScope';
import {
  buildSessionPreview,
  buildAuditReport,
  formatAgoSimple,
  formatReport,
  formatSessionDetail,
  buildAzureDemoSessions,
  renderCurrentRepoMemoryReport,
} from './extensionReports';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { gitLogArgs, parseGitLog, commitsToSessions } from './gitHistorySeeder';
import {
  generateKey,
  generateSalt,
  deriveKeyFromPassphrase,
  deserializeDb,
  EncryptionMode,
} from './storageCrypto';
import { canTransition, defaultLifecycleForBranch, LIFECYCLE_STATES } from './lifecycle';
import { authorFromHumanName } from './memoryScope';
import { OUTCOME_STATUSES, recordOutcome } from './outcomes';
import { renderSkillsFile, SKILLS_FILE } from './skillGen';
import {
  bundleFileName,
  CLEAR_SYNC_DIR,
  exportBundle,
  exportClearChunks,
  importBundle,
  importClearChunks,
  shareableLessons,
  SYNC_DIR,
} from './teamSync';
import { readStoreFile, sharedStorePath } from './storeFile';
import { buildDiagnostics, DiagnosticInputs, formatDiagnostics } from './diagnostics';
import { evaluateMemoryEffectiveness, formatAgentEvalReport } from './agentEval';
import { factCheckSweep, formatFactCheckReport } from './factCheck';
import { parsePolicy, POLICY_FILE } from './orgPolicy';

const execFileAsync = promisify(execFile);

let capture: SessionCapture;
let compressor: ContextCompressor;
let store: ContextStore;
let provider: ContextProvider;
let tree: SessionsTreeProvider;
let compressionTimer: NodeJS.Timeout | undefined;
let janitorTimer: NodeJS.Timeout | undefined;
let idleCheckTimer: NodeJS.Timeout | undefined;
let lastActivityMs = Date.now();
let lastIdleConsolidationMs = 0;
/**
 * In-memory, session-scoped suppression for the persist-preview modal. Once the
 * user confirms a snapshot in the current VS Code session, we stop prompting for
 * the remainder of this session. This is independent of the persisted
 * `previewBeforePersist` setting, so it works even when a Workspace-level
 * override or enterprise mode would otherwise force the modal back on every
 * compression cycle.
 */
let persistPromptSuppressedThisSession = false;
let statusBarItem: vscode.StatusBarItem;
let autosave: AutosaveTrigger | undefined;
/** Active storage-encryption material (v1.16.0), or null when mode is 'off'. */
let storageEncryptionActive: { key: Buffer; mode: EncryptionMode; salt?: Buffer } | null = null;
const ENC_SECRET_KEY = 'ghcpMem.storageEncryption.key';
const ENC_SALT_STATE_KEY = 'ghcpMem.storageEncryption.salt';
const DB_KEY_ENC_STATE = 'ghcpMem.contextDatabase.enc';
let reviewStateStore: vscode.Memento | undefined;
/** Last content hash written to session-memory.instructions.md — skip write if unchanged. */
let lastStartupContextHash: string | undefined;
/** Last content hash written to CLAUDE.md — skip write if unchanged. */
let lastClaudeMdHash: string | undefined;
/** File where we stash drained events on shutdown so the next activation can recover. */
let recoveryFile: vscode.Uri | undefined;
/** Promise that the (best-effort) shutdown compress is tracked through, so deactivate() can await it. */
let shutdownCompress: Promise<void> | undefined;
let reviewPromptInFlight = false;
/** Structured log output channel — visible via View > Output > GHCP-MEM. */
let memLog: vscode.OutputChannel;
/** Attributed author stamped on locally captured sessions (from git user.name). */
let defaultAuthor: string | undefined;

function log(level: 'INFO' | 'WARN' | 'ERROR', msg: string): void {
  memLog?.appendLine(`[${new Date().toISOString()}] [${level}] ${msg}`);
}

const REVIEW_PROMPT_KEY = 'ghcpMem.reviewPromptState';
const REVIEW_PROMPT_MIN_SUCCESSES = 3;
const REVIEW_PROMPT_MIN_SESSIONS = 3;
const REVIEW_PROMPT_COOLDOWN_MS = 14 * 24 * 60 * 60 * 1000;
const MARKETPLACE_REVIEW_URL =
  'https://marketplace.visualstudio.com/items?itemName=itcredibl.ghcp-mem&ssr=false#review-details';

interface ReviewPromptState {
  successes: number;
  rated: boolean;
  doNotAskAgain: boolean;
  lastPromptAt?: number;
}

/**
 * Read-only diagnostics exposed via `activate()`'s return value
 * (`vscode.extensions.getExtension(...).exports`). Exists because the
 * persisted-store state is otherwise unobservable from outside the extension
 * (globalState and SecretStorage are extension-private), which made the
 * storage-encryption contract untestable in the Extension Development Host.
 * No write surface — safe to expose unconditionally.
 */
export interface GhcpMemDiagnostics {
  /**
   * Re-read the persisted globalState payload and, when encrypted, decrypt it
   * with the active key — a true at-rest round-trip. `persistedSessionCount`
   * is null when a payload exists but cannot be parsed/decrypted.
   */
  verifyPersistedStore(): Promise<{
    encrypted: boolean;
    mode: EncryptionMode | 'off';
    persistedSessionCount: number | null;
  }>;
  /**
   * Exercise the read paths behind /search, /recent, /timeline and /entity.
   * Present only when the host carries the integration-test marker
   * (GHCP_MEM_ITEST_PHASE): extension exports are readable by every
   * co-installed extension, and on an encrypted store an unconditional
   * content probe would hand out plaintext the disk no longer shows.
   */
  probeRetrieval?(
    query: string,
    entityKey: string,
  ): {
    searchCount: number;
    recentCount: number;
    timelineCount: number;
    entitySessionCount: number;
  };
  /** Run an allowlisted read-only @mem command with a deterministic LM stub. Test hosts only (see probeRetrieval). */
  probeChatParticipant?(command: string, prompt: string, modelResponse?: string): Promise<string>;
}

export async function activate(
  context: vscode.ExtensionContext,
): Promise<GhcpMemDiagnostics | undefined> {
  memLog = vscode.window.createOutputChannel('GHCP-MEM');
  context.subscriptions.push(memLog);

  const config = getConfig();
  if (!config.enabled) {
    log('INFO', 'Disabled via settings.');
    return;
  }

  reviewStateStore = context.globalState;

  const backupDir = vscode.Uri.joinPath(context.globalStorageUri, 'backups');
  recoveryFile = vscode.Uri.joinPath(context.globalStorageUri, 'pending-events.json');
  // v1.16.0: acquire the storage-encryption key BEFORE constructing the store
  // so load() can decrypt (or fail closed without ever clobbering data).
  const encryption = await acquireStorageEncryption(context);
  if (encryption === 'abort') {
    log('ERROR', 'Storage encryption key unavailable — extension disabled for this session.');
    return;
  }
  storageEncryptionActive = encryption;
  // Enterprise mode resolves storageEncryption 'off' to 'os-keychain' (R1).
  // Tell the admin once which policy did that and where the opt-out lives.
  const rawEncSetting = vscode.workspace
    .getConfiguration('ghcpMem')
    .get('storageEncryption', 'off');
  if (encryption?.mode === 'os-keychain' && rawEncSetting === 'off') {
    const noticeKey = 'ghcpMem.enterpriseEncryptionNoticeShown';
    if (!context.globalState.get<boolean>(noticeKey)) {
      void context.globalState.update(noticeKey, true);
      void vscode.window.showInformationMessage(
        'GHCP-MEM enterprise mode: the memory store is encrypted at rest (AES-256-GCM, OS keychain). To keep it plaintext instead, set ghcpMem.enterpriseAllowPlaintext.',
      );
    }
  }
  store = new ContextStore(
    context.globalState,
    backupDir,
    encryption ?? undefined,
    sharedStorePath(),
  );
  // Absorb memory the MCP server, CI seeder or another window wrote while this one was closed.
  void store.pullExternal();
  compressor = new ContextCompressor();
  capture = new SessionCapture();
  provider = new ContextProvider(store);
  tree = new SessionsTreeProvider(store);

  await syncPolicySource();
  await maybeShowPrivacyWizard(context);
  // v1.14.0: kill the cold-start problem. If the store is empty and this
  // workspace is a git repo, offer to backfill memory from git history so
  // `@mem` answers real questions 30 seconds after install instead of after
  // days of live capture. Fire-and-forget: never blocks activation.
  void maybeOfferGitHistorySeed(context);

  capture.start();
  provider.register();

  // Recover any events left behind by an unclean shutdown of a previous
  // session. We deliberately re-inject before user activity starts so the
  // next compression pass naturally includes them, and we delete the
  // recovery file even on parse error to avoid an infinite-restore loop.
  void restorePendingEvents();

  // v1.20.0: governance + branch awareness. Fire-and-forget — none of this
  // may delay activation. A committed-but-invalid policy is surfaced loudly
  // and NOT applied here (local human capture keeps working; the external MCP
  // write surface independently fails closed on an invalid policy).
  void (async () => {
    const ws = vscode.workspace.workspaceFolders?.[0];
    if (ws) {
      let rawPolicy: string | undefined;
      try {
        rawPolicy = Buffer.from(
          await vscode.workspace.fs.readFile(
            vscode.Uri.joinPath(ws.uri, ...POLICY_FILE.split('/')),
          ),
        ).toString('utf-8');
      } catch {
        /* no committed policy — default allow */
      }
      if (rawPolicy !== undefined) {
        try {
          store.setOrgPolicy(parsePolicy(rawPolicy));
          log('INFO', `Organization memory policy loaded from ${POLICY_FILE}.`);
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          store.setOrgPolicyError(reason);
          log('ERROR', `Invalid ${POLICY_FILE}: ${reason}. Writes and injection are suspended.`);
          vscode.window.showWarningMessage(
            `GHCP-MEM: ${POLICY_FILE} is invalid, so memory writes and injection are suspended until it is fixed or removed.`,
          );
        }
      }
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], {
          cwd: ws.uri.fsPath,
        });
        store.setCurrentBranch(stdout.trim());
      } catch {
        /* not a git repo — branch-validity filtering stays off */
      }
      try {
        const { stdout } = await execFileAsync('git', ['config', 'user.name'], {
          cwd: ws.uri.fsPath,
        });
        defaultAuthor = authorFromHumanName(stdout);
      } catch {
        /* no git identity — sessions stay unattributed */
      }
    }
  })();

  vscode.window.registerTreeDataProvider('ghcpMem.sessionsView', tree);

  // Register the Language Model Tools so Copilot agent mode can auto-invoke memory search + store + audit.
  const toolDisposables: vscode.Disposable[] = [
    vscode.lm.registerTool('ghcpMem_search', new MemorySearchTool(store)),
    // Audit is always available — read-only workspace inspection, no write surface.
    vscode.lm.registerTool('ghcpMem_audit', new MemoryAuditTool()),
    // Lessons are read-only — consolidated semantic + procedural memory.
    vscode.lm.registerTool('ghcpMem_lessons', new MemoryLessonsTool(store)),
  ];
  if (!config.enterpriseMode && config.allowMcpWriteAccess) {
    toolDisposables.push(vscode.lm.registerTool('ghcpMem_store', new MemoryStoreTool(store)));
  }
  context.subscriptions.push(...toolDisposables);

  // Auto-register the MCP server so other tools can access GHCP-MEM sessions over the MCP protocol.
  const lmAny = vscode.lm as any;
  if (typeof lmAny.registerMcpServerDefinitionProvider === 'function') {
    const mcpBin = context.asAbsolutePath('out/mcpServer.js');
    // Build one stdio definition in the OFFICIAL API shape. v1.16.0 and
    // earlier implemented a nonexistent `resolve()` method returning a
    // nested `{command: {command, args}}` object — VS Code never called it,
    // and the missing contribution `label` surfaced as "Expected 'label' to
    // be a non-empty string" in Runtime Status at every activation (v1.16.1
    // fix). The correct surface is `provideMcpServerDefinitions()` returning
    // flat definitions, ideally via the McpStdioServerDefinition class.
    const buildDefinition = () => {
      // With encryption on, the headless MCP server needs the key to read the
      // sessions.json envelope. Passed via child-process env only — never
      // written to any config file on disk. Unless cross-repository recall is
      // enabled, the server is pinned to this workspace's repository scope.
      const env: Record<string, string> = storageEncryptionActive
        ? { GHCP_MEM_KEY: storageEncryptionActive.key.toString('hex') }
        : {};
      if (getConfig().mcpCrossRepoRecall) env.GHCP_MEM_ALLOW_CROSS_REPO = 'true';
      else env.GHCP_MEM_REPO_SCOPE = getRepoScopeSync().id;
      const StdioDef = (vscode as unknown as Record<string, any>).McpStdioServerDefinition;
      if (typeof StdioDef === 'function') {
        return new StdioDef('GHCP-MEM Session Memory', process.execPath, [mcpBin], env);
      }
      // Older hosts without the class accept a structurally-equivalent object.
      return {
        label: 'GHCP-MEM Session Memory',
        command: process.execPath,
        args: [mcpBin],
        env,
      };
    };
    context.subscriptions.push(
      lmAny.registerMcpServerDefinitionProvider('ghcp-mem.mcp', {
        provideMcpServerDefinitions() {
          return [buildDefinition()];
        },
        resolveMcpServerDefinition(server: unknown) {
          return server;
        },
      }),
    );
    log('INFO', 'MCP server provider registered.');
  }

  // Local neural semantic retrieval (v1.23.0, RET-001). Active only when the
  // user has explicitly run the setup command (assets present + hash-valid in
  // the shared directory) and the setting allows. Load failures surface as
  // the explicit 'lexical-fallback' retrieval mode, never silently.
  if (
    vscode.workspace.getConfiguration('ghcpMem').get<boolean>('semantic.enabled', true) &&
    !semanticDisabledByEnv() &&
    neuralAssetsPresent()
  ) {
    NeuralEmbedder.load()
      .then((embedder) => {
        store.neural = embedder;
        log('INFO', `Semantic retrieval enabled (${embedder.providerId}).`);
      })
      .catch((err) => {
        store.neuralLoadError = `semantic provider failed to load: ${err instanceof Error ? err.message : String(err)}`;
        log('WARN', store.neuralLoadError);
      });
  }

  // Hybrid retrieval embedder. Prefer the proposed neural `vscode.lm`
  // embeddings API when present; otherwise fall back to the dependency-free
  // local lexical embedding so dense hybrid search works by default. The
  // fallback is opt-out via `ghcpMem.localEmbeddings`.
  // Enterprise mode keeps text away from the model unless egress is approved. The local
  // lexical embedder never leaves the machine, so it stays available.
  (modelEgressAllowed(config.enterpriseMode, config.allowModelEgress)
    ? getEmbedder()
    : Promise.resolve(undefined)
  )
    .then((fn) => {
      if (fn) {
        store.setEmbedder(fn);
        log('INFO', 'Embedding-based hybrid search enabled (neural vscode.lm).');
      } else if (config.localEmbeddings) {
        store.setEmbedder(makeLocalEmbedder());
        log('INFO', 'Embedding-based hybrid search enabled (local lexical fallback).');
      }
    })
    .catch(() => {
      if (config.localEmbeddings) {
        store.setEmbedder(makeLocalEmbedder());
        log('INFO', 'Embedding-based hybrid search enabled (local lexical fallback).');
      }
    });

  // Measured token savings: wire VS Code's real model tokenizer so the OTel
  // export reports exact counts instead of the chars/4 heuristic. Best effort —
  // selecting a model for countTokens never prompts for consent (only
  // sendRequest does), and any failure leaves the heuristic in place.
  void (async () => {
    if (!modelEgressAllowed(config.enterpriseMode, config.allowModelEgress)) return;
    try {
      const models = await vscode.lm.selectChatModels();
      const model = models[0];
      if (model) {
        setTokenCounter((text) => Promise.resolve(model.countTokens(text)));
        log('INFO', 'Measured token savings enabled (vscode.lm tokenizer).');
      }
    } catch {
      /* keep chars/4 heuristic */
    }
  })();

  startCompressionTimer(config.compressionIntervalMinutes, config.idleTimeoutSeconds);
  startJanitorTimer();

  // Track editor activity so the idle-timeout compression knows when to fire.
  context.subscriptions.push(
    vscode.workspace.onDidChangeTextDocument(() => {
      lastActivityMs = Date.now();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => {
      lastActivityMs = Date.now();
    }),
  );

  // Context-pressure autosave — flushes when either event count or wall-clock
  // threshold is exceeded, so we never lose an unfinished session to an IDE
  // crash or reload.
  const cfg = vscode.workspace.getConfiguration('ghcpMem');
  const autoEnabled = cfg.get<boolean>('autosave.enabled', true);
  if (autoEnabled) {
    autosave = new AutosaveTrigger({
      eventThreshold: cfg.get<number>('autosave.eventThreshold', 40),
      minutesThreshold: cfg.get<number>('autosave.minutesThreshold', 20),
      getEventCount: () => capture.eventCount,
      onTrigger: async () => {
        await compressAndStore();
      },
    });
    autosave.start();
  }

  statusBarItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 50);
  statusBarItem.text = '$(history) MEM';
  statusBarItem.tooltip = 'GHCP-MEM — Click to capture snapshot';
  statusBarItem.command = 'ghcpMem.captureSnapshot';
  statusBarItem.show();
  updateStatusBar();

  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.captureSnapshot', async () => {
      await compressAndStore();
      vscode.window.setStatusBarMessage('$(check) GHCP-MEM: Snapshot captured.', 3000);
      void recordSuccessAndMaybePromptForRating();
    }),

    vscode.commands.registerCommand('ghcpMem.showContext', async () => {
      const stats = store.getStats();
      const recent = store.getRecentSessions(5);
      const doc = await vscode.workspace.openTextDocument({
        content: formatReport(stats, recent),
        language: 'markdown',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand('ghcpMem.runPrivacyWizard', async () => {
      await runPrivacyWizard(context);
      updateStatusBar();
    }),

    vscode.commands.registerCommand('ghcpMem.setupSemantic', async () => {
      const spec = recommendedProvider();
      const mb = Math.round(providerTotalBytes(spec) / 1e6);
      const choice = await vscode.window.showInformationMessage(
        `Semantic retrieval runs a local embedding model (${spec.key}) on a WASM ONNX runtime — no cloud calls, no native binaries. ` +
          `Setup downloads ~${mb} MB (model + runtime, every file verified against checksums pinned in the extension source) ` +
          `into ${providerDir(spec)}. Download now?`,
        { modal: true },
        'Download & Enable',
      );
      if (choice !== 'Download & Enable') return;
      try {
        await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title: 'GHCP-MEM semantic setup' },
          async (progress) => {
            await downloadNeuralAssets(spec, (msg, done, total) =>
              progress.report({ message: `${msg} (${Math.round((done / total) * 100)}%)` }),
            );
            progress.report({ message: 'loading model…' });
            store.neural = await NeuralEmbedder.load();
            store.neuralLoadError = undefined;
          },
        );
        vscode.window.showInformationMessage(
          `Semantic retrieval enabled (${store.neural!.providerId}). Existing memories are embedded incrementally during search, or all at once via "GHCP-MEM: Index Memories for Semantic Retrieval".`,
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `Semantic setup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),

    vscode.commands.registerCommand('ghcpMem.indexSemantic', async () => {
      if (!store.neural) {
        vscode.window.showWarningMessage(
          'Semantic retrieval is not enabled — run "GHCP-MEM: Set Up Semantic Retrieval" first.',
        );
        return;
      }
      const before = store.semanticIndexStatus();
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'GHCP-MEM semantic indexing' },
        async (progress) => {
          await store.ensureSemanticVectors(
            store.getAllSessions(),
            Number.MAX_SAFE_INTEGER,
            (done, total) => progress.report({ message: `${done}/${total} memories embedded` }),
          );
        },
      );
      const after = store.semanticIndexStatus();
      vscode.window.showInformationMessage(
        `Semantic index: ${after.embedded}/${after.total} memories embedded (${after.embedded - before.embedded} new).`,
      );
    }),

    vscode.commands.registerCommand('ghcpMem.semanticStatus', async () => {
      const status = store.semanticIndexStatus();
      if (!store.neural) {
        vscode.window.showInformationMessage(
          store.neuralLoadError
            ? `Semantic retrieval: FALLBACK — ${store.neuralLoadError}`
            : 'Semantic retrieval: off (lexical-only). Run "GHCP-MEM: Set Up Semantic Retrieval" to enable the local model.',
        );
        return;
      }
      vscode.window.showInformationMessage(
        `Semantic retrieval: on (${status.provider}) — ${status.embedded}/${status.total} memories embedded.`,
      );
    }),

    vscode.commands.registerCommand('ghcpMem.editProjectRules', async () => {
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (!ws) {
        vscode.window.showWarningMessage(
          'GHCP-MEM: open a workspace folder to edit project rules.',
        );
        return;
      }
      const dir = vscode.Uri.joinPath(ws.uri, '.github', 'memory');
      const file = vscode.Uri.joinPath(dir, 'rules.md');
      let created = false;
      try {
        await vscode.workspace.fs.stat(file);
      } catch {
        await vscode.workspace.fs.createDirectory(dir);
        await vscode.workspace.fs.writeFile(file, Buffer.from(serializeRulesFile([]), 'utf-8'));
        created = true;
      }
      const doc = await vscode.workspace.openTextDocument(file);
      await vscode.window.showTextDocument(doc);
      if (created) {
        vscode.window.showInformationMessage(
          'GHCP-MEM: created .github/memory/rules.md — add rules under a category, then commit it to share with your team.',
        );
      }
    }),

    vscode.commands.registerCommand('ghcpMem.auditMemory', async () => {
      const doc = await vscode.workspace.openTextDocument({
        content: buildAuditReport(store),
        language: 'markdown',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand('ghcpMem.purgeMemory', async () => {
      const choice = await vscode.window.showQuickPick(
        [
          {
            label: 'Current buffer',
            description: 'Discard uncompressed events and pending snippets',
            value: 'buffer' as const,
          },
          {
            label: 'Workspace memory',
            description: 'Delete sessions captured in this workspace',
            value: 'workspace' as const,
          },
          {
            label: 'All memory',
            description: 'Delete every stored session',
            value: 'all' as const,
          },
        ],
        { title: 'Purge GHCP-MEM data', ignoreFocusOut: true },
      );
      if (!choice) return;
      const confirm = await vscode.window.showWarningMessage(
        `Purge ${choice.label.toLowerCase()}? This cannot be undone.`,
        { modal: true },
        'Purge',
      );
      if (confirm !== 'Purge') return;
      if (choice.value === 'buffer') {
        capture.clearPending();
      } else if (choice.value === 'workspace') {
        await store.clearWorkspace();
      } else {
        await store.clear();
      }
      updateStatusBar();
      vscode.window.showInformationMessage(`GHCP-MEM: ${choice.label} purged.`);
    }),

    vscode.commands.registerCommand('ghcpMem.clearMemory', async () => {
      const answer = await vscode.window.showWarningMessage(
        'Clear ALL stored session context? This cannot be undone.',
        { modal: true },
        'Clear All',
      );
      if (answer === 'Clear All') {
        await store.clear();
        vscode.window.showInformationMessage('GHCP-MEM: Cleared.');
        updateStatusBar();
      }
    }),

    vscode.commands.registerCommand('ghcpMem.compressNow', async () => {
      const eventCount = capture.eventCount;
      if (eventCount === 0) {
        vscode.window.showInformationMessage('GHCP-MEM: No events to compress.');
        return;
      }
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `GHCP-MEM: Compressing ${eventCount} events...`,
          cancellable: false,
        },
        async () => {
          await compressAndStore();
        },
      );
      vscode.window.setStatusBarMessage('$(check) GHCP-MEM: Compression complete.', 3000);
      void recordSuccessAndMaybePromptForRating();
    }),

    vscode.commands.registerCommand('ghcpMem.exportMemory', async () => {
      const target = await vscode.window.showSaveDialog({
        filters: { JSON: ['json'] },
        defaultUri: vscode.Uri.file('ghcp-mem-export.json'),
      });
      if (!target) return;
      const json = await store.exportToJson();
      await vscode.workspace.fs.writeFile(target, Buffer.from(json, 'utf-8'));
      vscode.window.setStatusBarMessage(`$(check) GHCP-MEM: Exported to ${target.fsPath}`, 3000);
    }),

    vscode.commands.registerCommand('ghcpMem.importMemory', async () => {
      const picks = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: { JSON: ['json'] },
      });
      if (!picks?.length) return;
      const bytes = await vscode.workspace.fs.readFile(picks[0]);
      try {
        const result = await store.importFromJson(Buffer.from(bytes).toString('utf-8'), true);
        const skippedMsg =
          result.skippedInvalid > 0 ? ` (${result.skippedInvalid} skipped — invalid IDs)` : '';
        vscode.window.setStatusBarMessage(
          `$(check) GHCP-MEM: Imported ${result.imported} session(s)${skippedMsg}.`,
          3000,
        );
        updateStatusBar();
      } catch (err) {
        vscode.window.showErrorMessage(
          `GHCP-MEM: Import failed — ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),

    vscode.commands.registerCommand('ghcpMem.deleteSession', async (node?: TreeNode) => {
      const id = await pickSessionId(node);
      if (!id) return;
      const answer = await vscode.window.showWarningMessage(
        `Delete session ${id.substring(0, 8)}?`,
        { modal: true },
        'Delete',
      );
      if (answer !== 'Delete') return;
      await store.deleteSession(id);
      updateStatusBar();
    }),

    vscode.commands.registerCommand('ghcpMem.tagSession', async (node?: TreeNode) => {
      const id = await pickSessionId(node);
      if (!id) return;
      const tag = await vscode.window.showInputBox({
        prompt: 'Tag to add to this session',
        placeHolder: 'e.g. wip, migration, important',
      });
      if (!tag) return;
      await store.addTag(id, tag.trim());
    }),

    vscode.commands.registerCommand('ghcpMem.togglePin', async (node?: TreeNode) => {
      const id = await pickSessionId(node);
      if (!id) return;
      const s = store.getById(id);
      if (!s) return;
      if (s.userTags.includes('pinned')) {
        await store.removeTag(id, 'pinned');
        vscode.window.setStatusBarMessage('GHCP-MEM: session unpinned', 2000);
      } else {
        await store.addTag(id, 'pinned');
        vscode.window.setStatusBarMessage('GHCP-MEM: session pinned', 2000);
      }
    }),

    vscode.commands.registerCommand('ghcpMem.openSession', async (id?: string) => {
      if (!id) return;
      const s = store.getById(id);
      if (!s) return;
      const doc = await vscode.workspace.openTextDocument({
        content: formatSessionDetail(s),
        language: 'markdown',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand('ghcpMem.refreshView', () => tree.refresh()),

    vscode.commands.registerCommand('ghcpMem.filterSessions', async () => {
      const current = tree.getFilter();
      const scopePick = await vscode.window.showQuickPick(
        [
          { label: '$(workspace-trusted) Workspace', value: 'workspace' as const },
          { label: '$(repo) Repo (this git origin)', value: 'repo' as const },
          { label: '$(globe) All', value: 'all' as const },
        ],
        { placeHolder: `Scope (current: ${current.scope ?? 'workspace'})`, ignoreFocusOut: true },
      );
      if (!scopePick) return;
      const typePick = await vscode.window.showQuickPick(
        [
          { label: '(any type)', value: undefined },
          { label: 'feature', value: 'feature' as const },
          { label: 'bugfix', value: 'bugfix' as const },
          { label: 'refactor', value: 'refactor' as const },
          { label: 'docs', value: 'docs' as const },
          { label: 'test', value: 'test' as const },
          { label: 'chore', value: 'chore' as const },
          { label: 'research', value: 'research' as const },
          { label: 'config', value: 'config' as const },
          { label: 'security', value: 'security' as const },
          { label: 'deployment', value: 'deployment' as const },
          { label: 'infra', value: 'infra' as const },
          { label: 'unknown', value: 'unknown' as const },
        ],
        { placeHolder: 'Filter by observation type', ignoreFocusOut: true },
      );
      if (!typePick) return;
      const tag = await vscode.window.showInputBox({
        prompt: 'Filter by user tag (leave blank for none)',
        value: current.tag ?? '',
        ignoreFocusOut: true,
      });
      if (tag === undefined) return;
      const sinceStr = await vscode.window.showInputBox({
        prompt: 'Show sessions newer than N days (blank = no limit)',
        value: current.sinceDays ? String(current.sinceDays) : '',
        ignoreFocusOut: true,
        validateInput: (v) => (v && !/^\d+$/.test(v) ? 'Must be a positive integer' : null),
      });
      if (sinceStr === undefined) return;
      const text = await vscode.window.showInputBox({
        prompt: 'Free-text filter (blank to skip)',
        value: current.text ?? '',
        ignoreFocusOut: true,
      });
      if (text === undefined) return;
      tree.setFilter({
        scope: scopePick.value,
        type: typePick.value,
        tag: tag.trim() || undefined,
        sinceDays: sinceStr ? parseInt(sinceStr, 10) : undefined,
        text: text.trim() || undefined,
      });
    }),

    vscode.commands.registerCommand('ghcpMem.clearFilter', () => {
      tree.clearFilter();
    }),

    vscode.commands.registerCommand('ghcpMem.exportSessionMarkdown', async (node?: TreeNode) => {
      const { exportSessionMarkdown, exportSessionsMarkdown } = await import('./markdownExport');
      const sessions = node?.session ? [node.session] : store.getWorkspaceSessions();
      if (sessions.length === 0) {
        vscode.window.showInformationMessage('GHCP-MEM: No sessions to export.');
        return;
      }
      const body =
        sessions.length === 1
          ? exportSessionMarkdown(sessions[0])
          : exportSessionsMarkdown(sessions);
      const doc = await vscode.workspace.openTextDocument({ content: body, language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand('ghcpMem.runEval', async () => {
      const { runEvalSuite, formatEvalReport } = await import('./eval');
      const report = await runEvalSuite(store);
      const md = formatEvalReport(report);
      const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand('ghcpMem.runIntegrityAudit', async () => {
      const { runWorkspaceAudit, formatAuditReport, hasBlockingIssues } =
        await import('./integrityChecker');
      const { issues, rulesRun } = await runWorkspaceAudit();
      const md = formatAuditReport(issues, rulesRun);
      const doc = await vscode.workspace.openTextDocument({ content: md, language: 'markdown' });
      await vscode.window.showTextDocument(doc, { preview: true });
      if (hasBlockingIssues(issues)) {
        vscode.window.setStatusBarMessage(
          `$(alert) GHCP-MEM: ${issues.filter((i) => i.severity === 'error').length} integrity error(s) — see audit report`,
          5000,
        );
      }
    }),

    vscode.commands.registerCommand('ghcpMem.restoreBackup', async () => {
      const backups = await store.listBackups();
      if (backups.length === 0) {
        vscode.window.showInformationMessage('GHCP-MEM: No backups available yet.');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        backups.map((b) => ({ label: b.name, description: b.uri.fsPath, uri: b.uri })),
        { placeHolder: 'Select a backup to restore (will replace current memory)' },
      );
      if (!pick) return;
      const answer = await vscode.window.showWarningMessage(
        `Restore from ${pick.label}? This will replace all current memory.`,
        { modal: true },
        'Restore',
      );
      if (answer !== 'Restore') return;
      try {
        const n = await store.restoreFromBackup(pick.uri);
        vscode.window.showInformationMessage(`GHCP-MEM: Restored ${n} session(s).`);
        updateStatusBar();
      } catch (err) {
        vscode.window.showErrorMessage(
          `GHCP-MEM: Restore failed — ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),

    vscode.commands.registerCommand('ghcpMem.injectContextIntoChat', async () => {
      const query = await vscode.window.showInputBox({
        prompt: 'What are you about to work on? (Fetches matching memory and opens Copilot Chat.)',
        placeHolder: 'e.g., "rate limiter" or leave empty for recent workspace sessions',
      });
      if (query === undefined) return;

      const results = query.trim()
        ? await store.searchWithEmbedding(query, { workspaceOnly: true }, 5)
        : store.getRecentSessions(5);

      if (results.length === 0) {
        vscode.window.showInformationMessage('GHCP-MEM: No matching memory found.');
        return;
      }

      const lines: string[] = [
        '# Relevant GHCP-MEM context',
        '',
        `Query: ${query || '(recent sessions)'}`,
        '',
      ];
      for (const s of results) {
        const date = new Date(s.endTime).toISOString().slice(0, 10);
        lines.push(`## ${date} — ${s.observationType} (${s.id.substring(0, 8)})`);
        lines.push(s.summary);
        if (s.keyFiles.length) lines.push(`**Files:** ${s.keyFiles.slice(0, 5).join(', ')}`);
        if (s.decisions.length) lines.push(`**Decisions:** ${s.decisions.slice(0, 3).join('; ')}`);
        if (s.problemsSolved.length)
          lines.push(`**Solved:** ${s.problemsSolved.slice(0, 3).join('; ')}`);
        lines.push('');
      }
      const blob = lines.join('\n');
      await vscode.env.clipboard.writeText(blob);
      vscode.window.showInformationMessage(
        `GHCP-MEM: Copied ${results.length} memory entries to clipboard. Paste into Copilot Chat.`,
      );
      try {
        await vscode.commands.executeCommand('workbench.action.chat.open');
      } catch {
        /* ignore */
      }
    }),

    vscode.commands.registerCommand('ghcpMem.captureAzureContext', async () => {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'GHCP-MEM: Snapshotting Azure context…',
        },
        async () => {
          const rgPick = await vscode.window.showInputBox({
            prompt: 'Resource group to inventory (optional, leave empty to use az default)',
            placeHolder: 'my-rg',
          });
          const ctx = await captureAzureContext({
            includeResources: true,
            resourceGroup: rgPick?.trim() || undefined,
          });
          if (!ctx.subscriptionId && ctx.notes) {
            vscode.window.showWarningMessage(
              `GHCP-MEM: ${ctx.notes}. Install az CLI and run "az login" first.`,
            );
            return;
          }
          // v1.13.0: respect preserveCloudContextLevel on the manual snapshot
          // path too. If the user has the setting at 'none', the manual
          // command becomes a no-op with an informational message rather than
          // silently writing the full snapshot.
          const cloudCfg = getConfig();
          const gated = applyPreserveLevel(ctx, cloudCfg.preserveCloudContextLevel);
          if (!gated) {
            vscode.window.showInformationMessage(
              "GHCP-MEM: Azure context capture is disabled (ghcpMem.preserveCloudContextLevel = 'none').",
            );
            return;
          }
          const meta: AzureContextMeta = { ...gated, subsystems: ['cli'] };
          // v1.13.0: build the summary from the GATED snapshot so the
          // free-text doesn't leak the very identifiers the redaction policy
          // just suppressed. subscriptionName is preserved by the redactor
          // for human readability; subscriptionId / resourceGroup come out
          // as opaque tags when level=summary-only.
          const summaryParts = [
            `Manual Azure context snapshot.`,
            `Subscription: ${gated.subscriptionName ?? gated.subscriptionId ?? 'unknown'}.`,
          ];
          if (gated.resourceGroup) summaryParts.push(`Resource group: ${gated.resourceGroup}.`);
          if (gated.resourceIds?.length)
            summaryParts.push(`${gated.resourceIds.length} resource(s) inventoried.`);
          const wsF = vscode.workspace.workspaceFolders?.[0];
          const session: CompressedSession = {
            id: crypto.randomUUID(),
            workspaceId: wsF?.uri.toString() ?? 'unknown',
            workspaceName: wsF?.name ?? 'unknown',
            startTime: Date.now(),
            endTime: Date.now(),
            summary: summaryParts.join(' '),
            observationType: 'deployment',
            keyFiles: [],
            keyTopics: ['azure', 'context-snapshot'],
            decisions: [],
            problemsSolved: [],
            rawEventCount: 0,
            userTags: ['azure', 'context-snapshot'],
            redactionCount: 0,
            azureContext: meta,
          };
          await store.addSession(session);
          updateStatusBar();
          vscode.window.showInformationMessage(
            `GHCP-MEM: Azure snapshot saved (${ctx.subscriptionName ?? 'sub'}${ctx.resourceGroup ? ' / ' + ctx.resourceGroup : ''}).`,
          );
          void recordSuccessAndMaybePromptForRating();
        },
      );
    }),

    vscode.commands.registerCommand('ghcpMem.showHealth', async () => {
      const health = computeHealth(store.getAllSessions());
      const doc = await vscode.workspace.openTextDocument({
        content: formatHealthMarkdown(health),
        language: 'markdown',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand('ghcpMem.exportPack', async () => {
      const cfg = getConfig();
      if (cfg.enterpriseMode || !cfg.allowTeamExport) {
        vscode.window.showWarningMessage('GHCP-MEM: Pack export is disabled by enterprise policy.');
        return;
      }
      const name = await vscode.window.showInputBox({
        prompt: 'Pack name (short, no spaces)',
        placeHolder: 'e.g. payments-onboarding',
        validateInput: (v) =>
          /^[a-z0-9._-]+$/i.test(v.trim()) ? null : 'Use letters, digits, . _ -',
      });
      if (!name) return;
      const description = await vscode.window.showInputBox({
        prompt: 'Pack description (optional)',
      });
      const filterMode = await vscode.window.showQuickPick(
        [
          { label: 'Everything', detail: 'Export all sessions', value: 'all' },
          { label: 'By tag', detail: 'Only sessions matching a tag', value: 'tag' },
          { label: 'By type', detail: 'Only sessions of an observation type', value: 'type' },
        ],
        { placeHolder: 'What to export?' },
      );
      if (!filterMode) return;
      const opts: Parameters<typeof buildPack>[1] = {
        name: name.trim(),
        description,
        redactAgain: true,
      };
      if (filterMode.value === 'tag') {
        const tag = await vscode.window.showInputBox({
          prompt: 'Tag filter (comma-separated for OR)',
        });
        if (tag)
          opts.filterTags = tag
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
      } else if (filterMode.value === 'type') {
        const type = await vscode.window.showInputBox({
          prompt: 'Type filter (e.g. feature,bugfix)',
        });
        if (type)
          opts.filterTypes = type
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
      }
      const target = await vscode.window.showSaveDialog({
        filters: { 'GHCP-MEM Pack': ['json'] },
        defaultUri: vscode.Uri.file(`${name.trim()}.ghcpmem-pack.json`),
      });
      if (!target) return;
      const pack = buildPack(store, opts);
      await vscode.workspace.fs.writeFile(
        target,
        Buffer.from(JSON.stringify(pack, null, 2), 'utf-8'),
      );
      vscode.window.showInformationMessage(
        `GHCP-MEM: Exported ${pack.sessions.length} session(s) to ${target.fsPath}`,
      );
    }),

    vscode.commands.registerCommand('ghcpMem.importPack', async () => {
      const picks = await vscode.window.showOpenDialog({
        canSelectMany: false,
        filters: { 'GHCP-MEM Pack': ['json'] },
      });
      if (!picks?.length) return;
      const bytes = await vscode.workspace.fs.readFile(picks[0]);
      try {
        const pack = parsePack(Buffer.from(bytes).toString('utf-8'));
        const confirm = await vscode.window.showInformationMessage(
          `Import pack "${pack.name}" with ${pack.sessions.length} session(s)?${pack.description ? `\n\n${pack.description}` : ''}`,
          { modal: true },
          'Import',
        );
        if (confirm !== 'Import') return;
        const res = await importPack(store, pack);
        updateStatusBar();
        const conflictsTail = res.conflictsRaised
          ? ` ⚠️ ${res.conflictsRaised} potential conflict(s) raised — run \`@mem /conflicts\` to review.`
          : '';
        vscode.window.showInformationMessage(
          `GHCP-MEM: Imported ${res.imported} session(s) from pack "${pack.name}"${res.skipped ? ` (${res.skipped} already present)` : ''}.${conflictsTail}`,
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `GHCP-MEM: Pack import failed — ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),

    vscode.commands.registerCommand('ghcpMem.uninstallPack', async () => {
      const installed = listInstalledPacks(store);
      if (installed.length === 0) {
        vscode.window.showInformationMessage('GHCP-MEM: No packs installed.');
        return;
      }
      const pick = await vscode.window.showQuickPick(
        installed.map((p) => ({ label: p.name, description: `${p.count} session(s)` })),
        { placeHolder: 'Pack to uninstall' },
      );
      if (!pick) return;
      const confirm = await vscode.window.showWarningMessage(
        `Uninstall pack "${pick.label}" and delete its ${pick.description}?`,
        { modal: true },
        'Uninstall',
      );
      if (confirm !== 'Uninstall') return;
      const n = await uninstallPack(store, pick.label);
      updateStatusBar();
      vscode.window.showInformationMessage(
        `GHCP-MEM: Removed ${n} session(s) from pack "${pick.label}".`,
      );
    }),

    vscode.commands.registerCommand('ghcpMem.diagnose', async () => {
      const channel = vscode.window.createOutputChannel('GHCP-MEM Diagnostics');
      channel.clear();
      for (const line of formatDiagnostics(
        buildDiagnostics(await gatherDiagnostics(context.asAbsolutePath('out/mcpServer.js'))),
      )) {
        channel.appendLine(line);
      }
      channel.show(true);
    }),

    vscode.commands.registerCommand('ghcpMem.showMcpInfo', async () => {
      const cfg = getConfig();
      const storePath = sharedStorePath();
      // Locate the installed mcpServer.js (relative to this extension's out/).
      const extUri = vscode.extensions.getExtension('itcredibl.ghcp-mem')?.extensionUri;
      const mcpJs = extUri
        ? vscode.Uri.joinPath(extUri, 'out', 'mcpServer.js').fsPath
        : '<extension-install>/out/mcpServer.js';
      const snippet = [
        '# Connect External MCP Clients to GHCP-MEM',
        '',
        'GHCP-MEM mirrors its memory to `~/.ghcp-mem/sessions.json` so that any',
        'MCP-compatible client (Cursor, Cline, Windsurf, Claude Desktop, GitHub Copilot CLI, ...) can',
        'read the same store via the bundled stdio server.',
        '',
        `- Store file: \`${storePath}\``,
        `- Server script: \`${mcpJs}\``,
        '',
        '## Cursor / Cline / Windsurf (mcp.json)',
        '',
        '```json',
        ...externalMcpClientConfig(mcpJs).split('\n'),
        '```',
        '',
        '## GitHub Copilot CLI (/mcp)',
        '',
        'Use `/mcp add` in GitHub Copilot CLI, choose a local/stdio server, and point it at the same Node command shown above.',
        '',
        '```json',
        ...externalMcpClientConfig(mcpJs, { typed: true }).split('\n'),
        '```',
        '',
        '## Claude Desktop (claude_desktop_config.json)',
        '',
        '```json',
        ...externalMcpClientConfig(mcpJs).split('\n'),
        '```',
        '',
        '## Tools exposed',
        '',
        '- `ghcpMem_search(query, type?, sinceDays?, tag?, limit?)` — RRF-fused keyword + recency search.',
        '- `ghcpMem_recent(limit?)` — most recent sessions.',
        '- `ghcpMem_timeline(days?, limit?)` — chronological within a window.',
        '- `ghcpMem_get(id)` — full detail by ID or prefix.',
        cfg.enterpriseMode || !cfg.allowMcpWriteAccess
          ? '- Write tools are disabled by policy in this environment.'
          : '- `ghcpMem_store(...)` and `ghcpMem_delete(...)` are available in the MCP server.',
      ].join('\n');
      const doc = await vscode.workspace.openTextDocument({
        content: snippet,
        language: 'markdown',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand('ghcpMem.seedAzureDemo', async () => {
      const answer = await vscode.window.showInformationMessage(
        'Seed GHCP-MEM with 5 realistic Azure demo sessions? (Safe: tagged "demo", you can delete them anytime.)',
        { modal: true },
        'Seed',
      );
      if (answer !== 'Seed') return;
      const seeds = buildAzureDemoSessions();
      for (const s of seeds) await store.addSession(s);
      tree.refresh();
      updateStatusBar();
      vscode.window.setStatusBarMessage(
        `$(check) GHCP-MEM: Seeded ${seeds.length} Azure demo session(s). Filter by tag:demo to find them.`,
        4000,
      );
    }),
  );

  // ── Proactive context prediction ──
  // When the developer opens a file, silently surface any session history for it
  // in the status bar. Low-friction: no popup, just a glanceable affordance.
  {
    let proactiveCooldown: NodeJS.Timeout | undefined;
    const handleFileOpen = (doc: vscode.TextDocument) => {
      if (doc.uri.scheme !== 'file') return;
      if (!getConfig().enabled) return;
      if (proactiveCooldown) return; // debounce

      const relPath = vscode.workspace.asRelativePath(doc.uri.fsPath);
      const all = store.getAllSessions();
      const matches = all.filter((s) => s.keyFiles.some((sf) => matchFilePath(sf, relPath)));

      if (matches.length > 0) {
        const count = matches.length;
        const latest = [...matches].sort((a, b) => b.endTime - a.endTime)[0];
        const ago = formatAgoSimple(latest.endTime);
        const baseName = relPath.split('/').pop() ?? relPath;
        const msg = `$(history) ${count} mem session${count > 1 ? 's' : ''} for ${baseName} · last: ${ago} — @mem /related`;
        vscode.window.setStatusBarMessage(msg, 8000);
      }

      proactiveCooldown = setTimeout(() => {
        proactiveCooldown = undefined;
      }, 3000);
    };

    context.subscriptions.push(
      vscode.workspace.onDidOpenTextDocument(handleFileOpen),
      vscode.window.onDidChangeActiveTextEditor((e) => {
        if (e) handleFileOpen(e.document);
      }),
    );
  }

  // ── Team Memory Export ──
  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.exportTeamMemory', async () => {
      const cfg = getConfig();
      if (cfg.enterpriseMode || !cfg.allowTeamExport) {
        vscode.window.showWarningMessage('GHCP-MEM: Team export is disabled by enterprise policy.');
        return;
      }
      const wsF = vscode.workspace.workspaceFolders?.[0];
      if (!wsF) {
        vscode.window.showWarningMessage('GHCP-MEM: No workspace open.');
        return;
      }

      const all = store.getAllSessions();
      if (all.length === 0) {
        vscode.window.showWarningMessage('GHCP-MEM: No sessions to export.');
        return;
      }

      // Build the team context document
      const sorted = [...all].sort((a, b) => b.endTime - a.endTime);
      const unique = (arr: string[]) => [...new Set(arr)];
      const allDecisions = unique(sorted.flatMap((s) => s.decisions)).slice(0, 40);
      const allTopics = unique(sorted.flatMap((s) => s.keyTopics)).slice(0, 30);
      const allFiles = unique(sorted.flatMap((s) => s.keyFiles)).slice(0, 50);
      const recentSummaries = sorted.slice(0, 5);

      const lines: string[] = [
        '# Team Context — GHCP-MEM Memory Pack',
        `> Auto-generated by GHCP-MEM on ${new Date().toLocaleString()}. DO NOT edit manually.`,
        `> ${all.length} sessions captured across this workspace.`,
        '',
        '## Architecture & Decisions',
        '',
        ...allDecisions.map((d) => `- ${d}`),
        '',
        '## Key Files',
        '',
        ...allFiles.slice(0, 30).map((f) => `- \`${f}\``),
        '',
        '## Topics & Technologies',
        '',
        allTopics.join(', '),
        '',
        '## Recent Session Summaries',
        '',
        ...recentSummaries.map((s) => {
          const date = new Date(s.startTime).toLocaleDateString();
          const br = s.branchName ? ` · \`${s.branchName}\`` : '';
          return `### ${date} [${s.observationType}]${br}\n\n${s.summary}\n`;
        }),
        '',
        '---',
        `_Updated: ${new Date().toISOString()} · Sessions: ${all.length}_`,
      ];

      const content = lines.join('\n');
      const memDir = vscode.Uri.joinPath(wsF.uri, '.github', 'memory');
      const outFile = vscode.Uri.joinPath(memDir, 'team-context.md');

      try {
        await vscode.workspace.fs.createDirectory(memDir);
        await vscode.workspace.fs.writeFile(outFile, Buffer.from(content, 'utf-8'));
        const choice = await vscode.window.showInformationMessage(
          `GHCP-MEM: Team memory exported to .github/memory/team-context.md (${all.length} sessions, ${allDecisions.length} decisions).`,
          'Open File',
          'Dismiss',
        );
        if (choice === 'Open File') {
          const doc = await vscode.workspace.openTextDocument(outFile);
          await vscode.window.showTextDocument(doc, { preview: true });
        }
      } catch (err) {
        vscode.window.showErrorMessage(
          `GHCP-MEM: Failed to write team memory: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),
  );

  // ── v1.13.0: Per-repo memory controls + sensitive-data audit ──
  // Surfaces repoScope (which already partitions storage internally) as
  // three explicit palette commands so enterprise users can answer
  // "what does this extension know about THIS repo right now?" without
  // having to learn the scope config setting.

  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.showCurrentRepoMemory', async () => {
      const sessions = await getCurrentRepoSessions(store);
      if (sessions === null) {
        vscode.window.showInformationMessage(
          'GHCP-MEM: No git repo detected for the current workspace.',
        );
        return;
      }
      if (sessions.length === 0) {
        vscode.window.showInformationMessage(
          'GHCP-MEM: No memory for the current repo yet — open Copilot Chat and let GHCP-MEM capture a session.',
        );
        return;
      }
      const sorted = [...sessions].sort((a, b) => b.endTime - a.endTime);
      const doc = await vscode.workspace.openTextDocument({
        language: 'markdown',
        content: renderCurrentRepoMemoryReport(sorted),
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.deleteCurrentRepoMemory', async () => {
      const sessions = await getCurrentRepoSessions(store);
      if (sessions === null) {
        vscode.window.showInformationMessage(
          'GHCP-MEM: No git repo detected for the current workspace.',
        );
        return;
      }
      if (sessions.length === 0) {
        vscode.window.showInformationMessage('GHCP-MEM: Current repo has no memory to delete.');
        return;
      }
      // Modal so users can't fat-finger a destructive deletion in a quick-pick.
      // We name the scope label explicitly — typo-protective and self-documents
      // what's about to disappear.
      const scope = await getRepoScope();
      const label = scope.label || scope.id;
      const confirm = await vscode.window.showWarningMessage(
        `Delete ${sessions.length} session(s) for repo "${label}"? This cannot be undone (a rolling backup is kept; use "GHCP-MEM: Restore From Backup..." if you need to recover).`,
        { modal: true, detail: 'Sessions outside this repo are untouched.' },
        'Delete',
      );
      if (confirm !== 'Delete') return;
      const ids = sessions.map((s) => s.id);
      const deleted = await store.deleteSessions(ids);
      updateStatusBar();
      vscode.window.showInformationMessage(
        `GHCP-MEM: Deleted ${deleted} session(s) for repo "${label}".`,
      );
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.exportCurrentRepoMemory', async () => {
      const sessions = await getCurrentRepoSessions(store);
      if (sessions === null) {
        vscode.window.showInformationMessage(
          'GHCP-MEM: No git repo detected for the current workspace.',
        );
        return;
      }
      if (sessions.length === 0) {
        vscode.window.showInformationMessage('GHCP-MEM: Current repo has no memory to export.');
        return;
      }
      const scope = await getRepoScope();
      const wsF = vscode.workspace.workspaceFolders?.[0];
      const defaultName = `${(scope.label || scope.id).replace(/[^a-zA-Z0-9.-]/g, '_')}-memory.json`;
      const target = await vscode.window.showSaveDialog({
        defaultUri: wsF ? vscode.Uri.joinPath(wsF.uri, defaultName) : undefined,
        filters: { JSON: ['json'] },
        saveLabel: 'Export Repo Memory',
      });
      if (!target) return;
      const payload = {
        kind: 'ghcp-mem.repo-memory-export',
        schemaVersion: 1,
        exportedAt: new Date().toISOString(),
        repoScope: scope.id,
        repoScopeLabel: scope.label,
        sessionCount: sessions.length,
        sessions,
      };
      await vscode.workspace.fs.writeFile(
        target,
        Buffer.from(JSON.stringify(payload, null, 2), 'utf-8'),
      );
      vscode.window.showInformationMessage(
        `GHCP-MEM: Exported ${sessions.length} session(s) for repo "${scope.label || scope.id}" to ${target.fsPath}`,
      );
    }),
  );

  // v1.14.0: git-history seeding — palette entry point.
  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.seedFromGitHistory', async () => {
      const raw = await vscode.window.showInputBox({
        prompt: 'How many commits back should GHCP-MEM mine? (1–1000)',
        value: '200',
        validateInput: (v) =>
          /^\d+$/.test(v.trim()) && +v.trim() >= 1 && +v.trim() <= 1000
            ? undefined
            : 'Enter a number between 1 and 1000',
      });
      if (!raw) return;
      await seedFromGitHistory(Number.parseInt(raw.trim(), 10));
    }),
  );

  // v1.16.0: hand the MCP decryption key to external clients (Claude Desktop,
  // Cursor configured by hand). Clipboard-only on explicit user action — the
  // key is never written to any file by the extension.
  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.copyMcpEncryptionKey', async () => {
      if (!storageEncryptionActive) {
        vscode.window.showInformationMessage(
          'GHCP-MEM: storage encryption is off — external MCP clients need no key.',
        );
        return;
      }
      const confirm = await vscode.window.showWarningMessage(
        'Copy the storage-encryption key to the clipboard?',
        {
          modal: true,
          detail:
            "Paste it as GHCP_MEM_KEY in your external MCP client's env block, then clear the clipboard. Anyone with this key can read your memory store.",
        },
        'Copy Key',
      );
      if (confirm !== 'Copy Key') return;
      await vscode.env.clipboard.writeText(storageEncryptionActive.key.toString('hex'));
      vscode.window.setStatusBarMessage(
        '$(key) GHCP-MEM: encryption key copied — paste into your MCP client env, then clear the clipboard.',
        8000,
      );
    }),
  );

  // ── v1.20.0: agent-context-runtime commands ────────────────────────────
  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.setLifecycle', async (node?: TreeNode) => {
      const id = await pickSessionId(node);
      if (!id) return;
      const session = store.getAllSessions().find((s) => s.id === id);
      if (!session) return;
      const options = LIFECYCLE_STATES.filter((state) => canTransition(session.lifecycle, state));
      if (options.length === 0) {
        vscode.window.showInformationMessage(
          `GHCP-MEM: ${session.lifecycle} is terminal — no further transitions.`,
        );
        return;
      }
      const pick = await vscode.window.showQuickPick([...options], {
        placeHolder: `Lifecycle for ${id.substring(0, 8)} (current: ${session.lifecycle ?? 'unset'})`,
      });
      if (!pick) return;
      session.lifecycle = pick as MemoryLifecycle;
      session.lifecycleAt = Date.now();
      await store.flush();
      tree.refresh();
      vscode.window.showInformationMessage(`GHCP-MEM: lifecycle → ${pick}.`);
    }),

    vscode.commands.registerCommand('ghcpMem.recordOutcome', async (node?: TreeNode) => {
      const id = await pickSessionId(node);
      if (!id) return;
      const session = store.getAllSessions().find((s) => s.id === id);
      if (!session) return;
      const WHOLE = '(whole session)';
      const decision =
        session.decisions.length === 0
          ? WHOLE
          : await vscode.window.showQuickPick([WHOLE, ...session.decisions], {
              placeHolder: 'Which decision does this outcome evaluate?',
            });
      if (!decision) return;
      const status = await vscode.window.showQuickPick([...OUTCOME_STATUSES], {
        placeHolder: 'Observed result of the decision',
      });
      if (!status) return;
      const observed = await vscode.window.showInputBox({
        prompt:
          'Observed facts, semicolon-separated (e.g. "duplicate processing -91%; 0 incidents in 30 days")',
      });
      if (observed === undefined) return;
      try {
        recordOutcome(session, {
          status,
          decisionIndex: decision === WHOLE ? undefined : session.decisions.indexOf(decision),
          observations: observed
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean),
          reportedBy: defaultAuthor,
        });
      } catch (err) {
        vscode.window.showErrorMessage(
          `GHCP-MEM: ${err instanceof Error ? err.message : String(err)}`,
        );
        return;
      }
      await store.flush();
      tree.refresh();
      vscode.window.showInformationMessage(`GHCP-MEM: outcome "${status}" recorded.`);
    }),

    vscode.commands.registerCommand('ghcpMem.exportSkills', async () => {
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (!ws) {
        vscode.window.showWarningMessage('GHCP-MEM: open a workspace folder to export skills.');
        return;
      }
      const content = renderSkillsFile(
        shareableLessons(store.getLessons(), store.getAllSessions()),
      );
      const uri = vscode.Uri.joinPath(ws.uri, ...SKILLS_FILE.split('/'));
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
      await vscode.workspace.fs.writeFile(uri, Buffer.from(content, 'utf-8'));
      await ensureGitIgnored(ws.uri, SKILLS_FILE);
      vscode.window.showInformationMessage(
        `GHCP-MEM: learned skills written to ${SKILLS_FILE} (generated and git-ignored — commit deliberately to share). GHCP-MEM never executes them.`,
      );
    }),

    vscode.commands.registerCommand('ghcpMem.teamSyncExport', async () => {
      const config = getConfig();
      if (config.enterpriseMode || !config.allowTeamExport) {
        vscode.window.showWarningMessage('GHCP-MEM: team export is disabled by policy.');
        return;
      }
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (!ws) {
        vscode.window.showWarningMessage('GHCP-MEM: open a workspace folder to export a bundle.');
        return;
      }
      const SEALED = 'Sealed (encrypted bundle — repo readers see ciphertext)';
      const CLEAR = 'Clear (per-memory JSON chunks — PR-reviewable PLAINTEXT in git)';
      const mode = await vscode.window.showQuickPick([SEALED, CLEAR], {
        placeHolder: 'Sync mode — sealed is the privacy default',
      });
      if (!mode) return;
      const scope = await getRepoScope();
      if (mode === CLEAR) {
        const ANON = 'Anonymize authors (opaque per-author alias)';
        const ATTR = 'Keep attributed authors';
        const authorChoice = await vscode.window.showQuickPick([ATTR, ANON], {
          placeHolder: 'Clear chunks are plaintext — choose author handling',
        });
        if (!authorChoice) return;
        const chunks = exportClearChunks({
          sessions: store.getAllSessions(),
          scopeLabel: scope.label,
          anonymizeAuthors: authorChoice === ANON,
        });
        const dir = vscode.Uri.joinPath(ws.uri, ...CLEAR_SYNC_DIR.split('/'));
        await vscode.workspace.fs.createDirectory(dir);
        for (const chunk of chunks) {
          await vscode.workspace.fs.writeFile(
            vscode.Uri.joinPath(dir, chunk.fileName),
            Buffer.from(chunk.content, 'utf-8'),
          );
        }
        vscode.window.showInformationMessage(
          `GHCP-MEM: ${chunks.length} clear chunk(s) written to ${CLEAR_SYNC_DIR} (re-scrubbed, paths sanitized). They are PLAINTEXT — review the diff before committing. user/task/agent-scoped and retracted memories are never included.`,
        );
        return;
      }
      const passphrase = await vscode.window.showInputBox({
        prompt:
          'Team sync passphrase (min 8 chars). Share it with your team out-of-band — it never leaves this machine.',
        password: true,
        ignoreFocusOut: true,
        validateInput: (v) => (v.length >= 8 ? undefined : 'At least 8 characters'),
      });
      if (!passphrase) return;
      const bundle = exportBundle(
        { sessions: store.getAllSessions(), lessons: store.getLessons(), scopeLabel: scope.label },
        passphrase,
      );
      const dir = vscode.Uri.joinPath(ws.uri, ...SYNC_DIR.split('/'));
      await vscode.workspace.fs.createDirectory(dir);
      const file = vscode.Uri.joinPath(dir, bundleFileName(scope.label));
      await vscode.workspace.fs.writeFile(file, Buffer.from(bundle, 'utf-8'));
      vscode.window.showInformationMessage(
        `GHCP-MEM: encrypted sync bundle written to ${SYNC_DIR}. Commit and push it to share — user/task/agent-scoped and retracted memories are never included.`,
      );
    }),

    vscode.commands.registerCommand('ghcpMem.teamSyncImport', async () => {
      const ws = vscode.workspace.workspaceFolders?.[0];
      const SEALED = 'Sealed bundle (.ghcpmem, needs the passphrase)';
      const CLEAR = `Clear chunks (${CLEAR_SYNC_DIR}/mem_*.json)`;
      const mode = await vscode.window.showQuickPick([SEALED, CLEAR], {
        placeHolder: 'What are you importing?',
      });
      if (!mode) return;
      try {
        if (mode === CLEAR) {
          if (!ws) {
            vscode.window.showWarningMessage('GHCP-MEM: open a workspace folder to import.');
            return;
          }
          const dir = vscode.Uri.joinPath(ws.uri, ...CLEAR_SYNC_DIR.split('/'));
          let names: [string, vscode.FileType][] = [];
          try {
            names = await vscode.workspace.fs.readDirectory(dir);
          } catch {
            vscode.window.showInformationMessage(
              `GHCP-MEM: no ${CLEAR_SYNC_DIR} directory in this workspace — pull your team's branch first.`,
            );
            return;
          }
          const raws: string[] = [];
          for (const [name, type] of names) {
            if (type === vscode.FileType.File && /^mem_[a-f0-9]+\.json$/.test(name)) {
              raws.push(
                Buffer.from(
                  await vscode.workspace.fs.readFile(vscode.Uri.joinPath(dir, name)),
                ).toString('utf-8'),
              );
            }
          }
          const result = importClearChunks(raws, { sessions: store.getAllSessions() });
          for (const session of result.added) await store.addSession(session);
          tree.refresh();
          updateStatusBar();
          vscode.window.showInformationMessage(
            `GHCP-MEM: imported ${result.added.length} clear chunk(s) as team-origin memories (${result.skippedDuplicates} duplicate(s) skipped${result.invalid ? `, ${result.invalid} invalid file(s) ignored` : ''}). Team memories rank discounted until you /accept them or record an improved outcome.`,
          );
          return;
        }
        const picked = await vscode.window.showOpenDialog({
          canSelectMany: false,
          filters: { 'GHCP-MEM sync bundle': ['ghcpmem'] },
          defaultUri: ws ? vscode.Uri.joinPath(ws.uri, ...SYNC_DIR.split('/')) : undefined,
        });
        if (!picked?.[0]) return;
        const passphrase = await vscode.window.showInputBox({
          prompt: 'Passphrase for this sync bundle',
          password: true,
          ignoreFocusOut: true,
        });
        if (!passphrase) return;
        const raw = Buffer.from(await vscode.workspace.fs.readFile(picked[0])).toString('utf-8');
        const result = importBundle(raw, passphrase, {
          sessions: store.getAllSessions(),
          lessons: store.getLessons(),
          tombstones: store.getTombstones(),
        });
        for (const session of result.added) await store.addSession(session);
        if (result.lessonsAdded.length)
          await store.setLessons([...store.getLessons(), ...result.lessonsAdded]);
        tree.refresh();
        updateStatusBar();
        vscode.window.showInformationMessage(
          `GHCP-MEM: imported ${result.added.length} session(s) and ${result.lessonsAdded.length} lesson(s) from "${result.scopeLabel}" (${result.skippedDuplicates} duplicate(s) skipped). Team memories rank discounted until locally corroborated.`,
        );
      } catch (err) {
        vscode.window.showErrorMessage(
          `GHCP-MEM: import failed — ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }),

    vscode.commands.registerCommand('ghcpMem.showAgentEval', async () => {
      const report = formatAgentEvalReport(evaluateMemoryEffectiveness(store.getAllSessions()));
      const doc = await vscode.workspace.openTextDocument({
        content: report,
        language: 'markdown',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),

    vscode.commands.registerCommand('ghcpMem.verifyMemoryFacts', async () => {
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (!ws) {
        vscode.window.showWarningMessage('GHCP-MEM: open a workspace folder to verify facts.');
        return;
      }
      const sweep = await factCheckSweep(
        store.getAllSessions().slice().reverse(),
        (rel) =>
          vscode.workspace.fs.stat(vscode.Uri.joinPath(ws.uri, ...rel.split('/'))).then(
            () => true,
            () => false,
          ),
        { maxSessions: 200 },
      );
      const doc = await vscode.workspace.openTextDocument({
        content: formatFactCheckReport(sweep),
        language: 'markdown',
      });
      await vscode.window.showTextDocument(doc, { preview: true });
    }),
  );

  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.auditSensitiveData', async () => {
      const { runWorkspaceAudit, formatAuditReport, sensitiveDataRule } =
        await import('./integrityChecker');
      const { issues, rulesRun } = await runWorkspaceAudit([sensitiveDataRule]);
      if (rulesRun.length === 0) {
        vscode.window.showInformationMessage('GHCP-MEM: No workspace open to scan.');
        return;
      }
      const sensitiveIssues = issues.filter((i) => i.severity === 'error');
      if (sensitiveIssues.length === 0) {
        vscode.window.showInformationMessage(
          'GHCP-MEM: Sensitive-data scan — every generated memory file is clean under the current redaction policy.',
        );
        return;
      }
      const action = await vscode.window.showWarningMessage(
        `GHCP-MEM: Sensitive-data scan found ${sensitiveIssues.length} file(s) with credential shapes that the current redactor would strip but didn't strip at capture time.`,
        { modal: true, detail: 'Open the audit report to see the breakdown by file/class.' },
        'Open Report',
        'Redact Now',
        'Cancel',
      );
      if (action === 'Open Report') {
        const md = formatAuditReport(issues, rulesRun);
        const doc = await vscode.workspace.openTextDocument({ language: 'markdown', content: md });
        await vscode.window.showTextDocument(doc, { preview: true });
      } else if (action === 'Redact Now') {
        // Trigger a regeneration of the auto-injected context file (which is
        // the file most commonly flagged). The user can also re-run /rules add
        // for any flagged project-rules content.
        await vscode.commands.executeCommand('ghcpMem.compressNow');
        vscode.window.showInformationMessage(
          'GHCP-MEM: Compressed current session — the auto-injected context file will be re-redacted on the next write.',
        );
      }
    }),
  );

  // ── Game-changing UX features ──

  // Visual memory timeline
  context.subscriptions.push(
    vscode.commands.registerCommand('ghcpMem.openTimeline', () => {
      MemoryTimelinePanel.show(store, context);
    }),
  );

  // File session history quick-pick — invoked by the CodeLens
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'ghcpMem.showFileHistory',
      async (relPath?: string, sessions?: CompressedSession[]) => {
        // When called programmatically (CodeLens) sessions are passed directly.
        // When triggered from the command palette, derive from active editor.
        let targetPath = relPath;
        let targetSessions = sessions;

        if (!targetPath || !targetSessions) {
          const doc = vscode.window.activeTextEditor?.document;
          if (!doc) {
            vscode.window.showWarningMessage('GHCP-MEM: No active file.');
            return;
          }
          targetPath = vscode.workspace.asRelativePath(doc.uri.fsPath);
          const codeLens = new SessionCodeLensProvider(store);
          targetSessions = codeLens.findSessionsForFile(targetPath, doc.uri.fsPath);
          codeLens.dispose();
        }

        if (!targetSessions || targetSessions.length === 0) {
          vscode.window.showInformationMessage(`GHCP-MEM: No session history for "${targetPath}".`);
          return;
        }

        const items: vscode.QuickPickItem[] = targetSessions.map(
          (s) =>
            ({
              label: `$(history) [${s.observationType}]  ${new Date(s.endTime).toLocaleString()}`,
              description: s.id.substring(0, 8),
              detail: s.summary.substring(0, 200),
              id: s.id,
            }) as vscode.QuickPickItem & { id: string },
        );

        const pick = (await vscode.window.showQuickPick(items, {
          title: `Session history: ${targetPath}`,
          placeHolder: `${targetSessions.length} session(s) touched this file`,
          matchOnDescription: true,
          matchOnDetail: true,
        })) as (vscode.QuickPickItem & { id: string }) | undefined;

        if (pick?.id) {
          await vscode.commands.executeCommand('workbench.action.chat.open', {
            query: `@mem /detail ${pick.id}`,
          });
        }
      },
    ),
  );

  // Session CodeLens — shows session count inline on files
  const codeLensProvider = new SessionCodeLensProvider(store);
  context.subscriptions.push(
    codeLensProvider,
    vscode.languages.registerCodeLensProvider({ scheme: 'file' }, codeLensProvider),
  );

  log('INFO', 'Timeline, file history, and CodeLens features registered.');

  if (config.autoInjectStartupContext) {
    // Load team-shared project rules before the first injection so they are
    // present in the generated context from activation onward.
    await provider.refreshProjectRules();
    // A `/rules` mutation (or external edit) rewrites the generated context.
    provider.setRulesChangedHook(async () => {
      if (!getConfig().autoInjectStartupContext) return;
      await writeStartupContext();
      await writeCrossEditorContext();
    });
    watchProjectRules(context);
    await writeStartupContext();
    writeCrossEditorContext();
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('ghcpMem')) {
        const c = getConfig();
        if (compressionTimer) clearInterval(compressionTimer);
        if (idleCheckTimer) clearInterval(idleCheckTimer);
        startCompressionTimer(c.compressionIntervalMinutes, c.idleTimeoutSeconds);
        startJanitorTimer();
        void syncPolicySource();
      }
    }),
  );

  context.subscriptions.push(capture, store, provider, tree, statusBarItem);

  context.subscriptions.push({
    dispose: () => {
      if (compressionTimer) clearInterval(compressionTimer);
      if (idleCheckTimer) clearInterval(idleCheckTimer);
      if (janitorTimer) clearInterval(janitorTimer);
      // 1. Synchronously write any drained events to disk FIRST so even if the
      //    LM compress below hangs or the host is killed, the next activation
      //    can pick the events back up. This is the only safe step here.
      try {
        const snapshot = capture.drain();
        if (snapshot.events.length > 0) {
          writeRecoveryFileSync(
            snapshot.events,
            snapshot.azureSubsystems,
            snapshot.azureTags,
            snapshot.redactionCount,
          );
        }
        // Re-inject so the async compress below still has something to work on.
        for (const e of snapshot.events) capture.pushExistingEvent?.(e);
      } catch {
        /* swallow — recovery file is best-effort */
      }
      // 2. Kick off a best-effort compress. deactivate() awaits this promise.
      shutdownCompress = compressAndStore()
        .then(() => {
          try {
            deleteRecoveryFileSync();
          } catch {
            /* ignore */
          }
        })
        .catch(() => {
          /* leave recovery file in place for next activate */
        });
    },
  });

  const stats = store.getStats();
  log('INFO', `Active. ${stats.workspaceSessions} workspace session(s) available.`);

  // Health threshold notification — warn when score falls below 30.
  const health = computeHealth(store.getAllSessions());
  const healthThreshold = vscode.workspace
    .getConfiguration('ghcpMem')
    .get<number>('healthAlertThreshold', 30);
  if (health.score < healthThreshold && stats.totalSessions > 0) {
    vscode.window
      .showWarningMessage(
        `GHCP-MEM: Memory health is low (${health.score}/100). Run "GHCP-MEM: Show Memory Health Score" for details.`,
        'Show Health',
      )
      .then((action) => {
        if (action === 'Show Health') {
          vscode.commands.executeCommand('ghcpMem.showHealth');
        }
      });
  }

  return buildActivationDiagnostics(context);
}

/** The read-only handle `activate()` returns for the Extension Development Host suite. */
function buildActivationDiagnostics(context: vscode.ExtensionContext): GhcpMemDiagnostics {
  return {
    async verifyPersistedStore() {
      const encBlob = context.globalState.get<string>(DB_KEY_ENC_STATE);
      if (typeof encBlob === 'string' && encBlob.length > 0) {
        const parsed = storageEncryptionActive
          ? deserializeDb<{ sessions?: unknown[] }>(encBlob, storageEncryptionActive.key)
          : null;
        return {
          encrypted: true,
          mode: storageEncryptionActive?.mode ?? 'off',
          persistedSessionCount: Array.isArray(parsed?.sessions) ? parsed.sessions.length : null,
        };
      }
      const plain = context.globalState.get<{ sessions?: unknown[] }>('ghcpMem.contextDatabase');
      return {
        encrypted: false,
        mode: 'off',
        persistedSessionCount: Array.isArray(plain?.sessions) ? plain.sessions.length : null,
      };
    },
    // Content-returning probes exist only in an integration-test host: any
    // co-installed extension can call activate()'s exports, and with
    // storageEncryption on these would return plaintext memory that the
    // disk no longer exposes. The EDH runner and the VSIX smoke both set
    // GHCP_MEM_ITEST_PHASE; a production host never does.
    ...(process.env.GHCP_MEM_ITEST_PHASE
      ? {
          probeRetrieval(query: string, entityKey: string) {
            const entity = buildEntityRecord(entityKey, store.getAllSessions());
            return {
              searchCount: store.search(query, {}, 5).length,
              recentCount: store.getRecentSessions(5).length,
              timelineCount: store.timeline(Date.now(), 24 * 30, 5).length,
              entitySessionCount: entity?.sessionCount ?? 0,
            };
          },
          async probeChatParticipant(command: string, prompt: string, modelResponse?: string) {
            return provider.handleReadOnlyForDiagnostics(command, prompt, modelResponse);
          },
        }
      : {}),
  };
}

async function syncPolicySource(): Promise<void> {
  const source = getConfig().policySource;
  if (!source) {
    await refreshPolicyRedactionRules(undefined);
    return;
  }

  try {
    const count = await refreshPolicyRedactionRules(source);
    log('INFO', `Loaded ${count} policy redaction rule(s) from ${source}.`);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    log('WARN', `Policy source load failed for ${source}: ${message}`);
  }
}

export async function deactivate(): Promise<void> {
  // VS Code waits a bounded amount of time for this to settle. If the
  // in-flight compress hasn't finished by then the host is killed — but
  // the synchronous recovery-file write in the subscription dispose above
  // means the events are already safe on disk for next activation.
  if (shutdownCompress) {
    try {
      await shutdownCompress;
    } catch {
      /* ignore */
    }
  }
}

// ── Recovery helpers ────────────────────────────────────────

interface RecoveryPayload {
  version: 1;
  capturedAt: number;
  events: SessionEvent[];
  azureSubsystems: string[];
  azureTags: string[];
  redactionCount: number;
}

function writeRecoveryFileSync(
  events: SessionEvent[],
  azureSubsystems: string[],
  azureTags: string[],
  redactionCount: number,
): void {
  if (!recoveryFile) return;
  // Cap the events we persist to keep the synchronous write fast and bounded.
  // 500 most-recent events is well within the compressor's useful window;
  // anything older in a 3000-event buffer is context the LM would have
  // truncated anyway. At ~500 bytes/event this keeps the file under ~250 KB.
  const MAX_RECOVERY_EVENTS = 500;
  const eventsToSave =
    events.length > MAX_RECOVERY_EVENTS ? events.slice(-MAX_RECOVERY_EVENTS) : events;
  const payload: RecoveryPayload = {
    version: 1,
    capturedAt: Date.now(),
    events: eventsToSave,
    azureSubsystems,
    azureTags,
    redactionCount,
  };
  try {
    const p = recoveryFile.fsPath;
    fsSync.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.${process.pid}.tmp`;
    fsSync.writeFileSync(tmp, JSON.stringify(payload), { encoding: 'utf8', mode: 0o600 });
    fsSync.renameSync(tmp, p);
  } catch {
    // Best-effort — don't block shutdown on disk errors.
  }
}

function deleteRecoveryFileSync(): void {
  if (!recoveryFile) return;
  try {
    fsSync.unlinkSync(recoveryFile.fsPath);
  } catch {
    /* ignore */
  }
}

async function restorePendingEvents(): Promise<void> {
  if (!recoveryFile) return;
  let bytes: Uint8Array;
  try {
    bytes = await vscode.workspace.fs.readFile(recoveryFile);
  } catch {
    return; // No recovery file — normal case.
  }
  let payload: RecoveryPayload | undefined;
  try {
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf-8')) as RecoveryPayload;
    if (parsed && parsed.version === 1 && Array.isArray(parsed.events)) {
      payload = parsed;
    }
  } catch {
    /* malformed — drop it */
  }
  // Always delete the file, even on parse error, to prevent infinite recovery loops.
  try {
    await vscode.workspace.fs.delete(recoveryFile);
  } catch {
    /* ignore */
  }
  if (!payload || payload.events.length === 0) return;
  for (const e of payload.events) capture.pushExistingEvent?.(e);
  log('INFO', `Restored ${payload.events.length} event(s) from prior session.`);
}

// ── Internals ───────────────────────────────────────────────

async function pickSessionId(node?: TreeNode): Promise<string | undefined> {
  if (node?.session) return node.session.id;
  const sessions = store.getAllSessions().slice().reverse();
  if (sessions.length === 0) {
    vscode.window.showInformationMessage('No sessions stored.');
    return undefined;
  }
  const pick = await vscode.window.showQuickPick(
    sessions.map((s) => ({
      label: `[${s.observationType}] ${new Date(s.startTime).toLocaleString()}`,
      description: s.id.substring(0, 8),
      detail: s.summary.substring(0, 120),
      id: s.id,
    })),
    { placeHolder: 'Select a session' },
  );
  return pick?.id;
}

async function compressAndStore(): Promise<void> {
  const { events, redactionCount, azureSubsystems, azureTags } = capture.drain();
  if (events.length === 0) return;
  setStatusBarState('compressing');
  try {
    const session = await compressor.compress({
      events,
      sessionStartTime: capture.startTime,
      captureRedactionCount: redactionCount,
      azureSubsystems,
      azureTags,
    });
    if (session) {
      // v1.20.0: lifecycle + author stamping. Mainline work is `implemented`,
      // feature-branch work `experimental` (branch-confined until merged).
      if (session.branchName) store.setCurrentBranch(session.branchName);
      session.lifecycle ??= defaultLifecycleForBranch(session.branchName);
      session.author ??= defaultAuthor;
      const quality = scoreSessionQuality(session);
      session.qualityScore = quality.score;
      const floor = getConfig().qualityFloor;
      if (quality.score < floor) {
        session.lowQuality = true;
        log(
          'INFO',
          `dropping low-quality session ${session.id} (score=${quality.score.toFixed(2)} < ${floor}): ${quality.reasons.join(', ')}`,
        );
        capture.resetStartTime();
        setStatusBarState('idle');
        return;
      }
      if (!(await confirmPersistSession(session))) {
        setStatusBarState('idle');
        return;
      }
      await store.addSession(session);
      capture.resetStartTime();
      setStatusBarState('idle');
      autosave?.notifyFlushed();
      const config = getConfig();
      if (config.autoInjectStartupContext) {
        writeStartupContext();
        writeCrossEditorContext();
      }
    } else {
      setStatusBarState('idle');
    }
  } catch (err) {
    setStatusBarState('error');
    log('ERROR', `compressAndStore failed: ${err instanceof Error ? err.message : String(err)}`);
    throw err;
  }
}

async function confirmPersistSession(session: CompressedSession): Promise<boolean> {
  const config = getConfig();
  if (!config.previewBeforePersist && !config.enterpriseMode) return true;

  // Once the user has confirmed a snapshot in this session, don't prompt again
  // for the rest of it — even if a Workspace-level setting or enterprise mode
  // would otherwise re-arm the modal on every compression cycle.
  if (persistPromptSuppressedThisSession) return true;

  const preview = buildSessionPreview(session);
  const doc = await vscode.workspace.openTextDocument({ content: preview, language: 'markdown' });
  // Open the preview beside the code without stealing focus, so it sits
  // "behind" the editor the user is working in rather than taking over the
  // active group. It stays wired up (clickable tab) for as long as the modal
  // is up, then we close it after the decision so it doesn't linger.
  await vscode.window.showTextDocument(doc, {
    preview: true,
    viewColumn: vscode.ViewColumn.Beside,
    preserveFocus: true,
  });

  const closePreview = async (): Promise<void> => {
    try {
      const tab = vscode.window.tabGroups.all
        .flatMap((g) => g.tabs)
        .find(
          (t) =>
            t.input instanceof vscode.TabInputText && t.input.uri.toString() === doc.uri.toString(),
        );
      if (tab) await vscode.window.tabGroups.close(tab);
    } catch {
      // Best-effort cleanup; never block persistence on a stale tab.
    }
  };

  // The "don't ask again" path. When the user picks this, we permanently
  // disable previewBeforePersist so they're never interrupted again. If
  // enterpriseMode is the reason the prompt was forced on, we tell them
  // explicitly that enterprise mode keeps it on regardless.
  const PERSIST_ALWAYS = "Persist, don't ask again";
  const PERSIST_ONCE = 'Persist';
  const DISCARD = 'Discard';

  const choice = await vscode.window.showInformationMessage(
    'Persist this compressed memory snapshot?',
    {
      modal: true,
      detail:
        'Pick "don\'t ask again" to silence this prompt for future captures. Re-enable any time in Settings: ghcpMem.previewBeforePersist.',
    },
    PERSIST_ALWAYS,
    PERSIST_ONCE,
    DISCARD,
  );

  // Decision made — tear down the side preview so it doesn't linger in the
  // user's editor regardless of which button they picked.
  await closePreview();

  if (choice === PERSIST_ALWAYS) {
    // Suppress for the rest of this session immediately. This is the part the
    // user can rely on: even if the persisted setting below is overridden by a
    // Workspace value or enterprise mode, they won't be prompted again until
    // VS Code is restarted.
    persistPromptSuppressedThisSession = true;
    try {
      // Globally — survives across workspaces. Matches user intent ("once and for all").
      await vscode.workspace
        .getConfiguration('ghcpMem')
        .update('previewBeforePersist', false, vscode.ConfigurationTarget.Global);
      if (config.enterpriseMode) {
        // Enterprise mode forces previewBeforePersist back on via the OR in
        // getConfig(), so the Global update above won't survive a restart. It's
        // silenced for the rest of this session via the in-memory flag; be
        // honest that it will return next session unless enterprise mode is off.
        const followUp = await vscode.window.showWarningMessage(
          'GHCP-MEM: persist prompt silenced for this session, but enterprise mode re-enables it on restart. To fully silence it, also disable ghcpMem.enterpriseMode.',
          'Open Settings',
        );
        if (followUp === 'Open Settings') {
          void vscode.commands.executeCommand(
            'workbench.action.openSettings',
            'ghcpMem.enterpriseMode',
          );
        }
      } else {
        vscode.window.setStatusBarMessage(
          '$(check) GHCP-MEM: persist prompt disabled. Re-enable in Settings: ghcpMem.previewBeforePersist',
          5000,
        );
      }
    } catch (err) {
      // Setting update can fail in unusual hosts (e.g. read-only configs).
      // Persist the snapshot anyway — the user's intent was "yes, save".
      log(
        'WARN',
        `Failed to persist 'don't ask again' choice: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return true;
  }

  return choice === PERSIST_ONCE;
}

function startCompressionTimer(intervalMinutes: number, idleSeconds = 30): void {
  compressionTimer = setInterval(
    async () => {
      if (capture.eventCount > 0) await compressAndStore();
    },
    intervalMinutes * 60 * 1000,
  );

  // Idle-aware compression: fires ASAP when the developer stops typing for
  // idleSeconds, rather than waiting the full interval. Set idleSeconds to 0
  // to rely only on the interval timer. Polls every 5 s; lightweight.
  if (idleSeconds > 0) {
    idleCheckTimer = setInterval(async () => {
      if (capture.eventCount > 0 && Date.now() - lastActivityMs >= idleSeconds * 1000) {
        lastActivityMs = Date.now(); // reset so we don't fire again immediately
        await compressAndStore();
        return;
      }
      // Sleep-time consolidation: when there is nothing pending to compress but
      // the developer has gone idle, opportunistically warm lessons + embeddings
      // so search stays sharp between weekly janitor ticks. Rate-limited to once
      // per hour so it never competes with active work.
      const IDLE_CONSOLIDATION_COOLDOWN_MS = 60 * 60 * 1000;
      if (
        capture.eventCount === 0 &&
        Date.now() - lastActivityMs >= idleSeconds * 1000 &&
        Date.now() - lastIdleConsolidationMs >= IDLE_CONSOLIDATION_COOLDOWN_MS
      ) {
        lastIdleConsolidationMs = Date.now();
        try {
          const r = await runIdleConsolidation(store);
          if (r.lessonsCreated || r.lessonsReinforced || r.embeddingsBackfilled) {
            log(
              'INFO',
              `idle-consolidation: lessons+${r.lessonsCreated}/~${r.lessonsReinforced} embedded=${r.embeddingsBackfilled}`,
            );
          }
        } catch (err) {
          log(
            'WARN',
            `idle consolidation failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }, 5_000);
  }
}

function startJanitorTimer(): void {
  if (janitorTimer) {
    clearInterval(janitorTimer);
    janitorTimer = undefined;
  }
  const cfg = vscode.workspace.getConfiguration('ghcpMem');
  if (!cfg.get<boolean>('janitorEnabled', true)) return;
  const days = Math.max(1, cfg.get<number>('janitorIntervalDays', 7));
  const pruneAfterDays = Math.max(0, cfg.get<number>('janitorPruneAfterDays', 0));
  const tick = async () => {
    try {
      const c = getConfig();
      const r = await runJanitor(store, {
        qualityFloor: c.qualityFloor,
        pruneAfterDays,
      });
      log(
        'INFO',
        `janitor: rescored=${r.rescored} flagged=${r.flagged} unflagged=${r.unflagged} pruned=${r.pruned} embedded=${r.embeddingsBackfilled}`,
      );
      // v1.20.0: autonomous fact-check — do the paths this memory talks about
      // still exist? Advisory only; results land in the log and the on-demand
      // "Verify Memory Facts" report, never in silent mutation.
      const ws = vscode.workspace.workspaceFolders?.[0];
      if (ws) {
        const sweep = await factCheckSweep(
          store.getAllSessions().slice().reverse(),
          (rel) =>
            vscode.workspace.fs.stat(vscode.Uri.joinPath(ws.uri, ...rel.split('/'))).then(
              () => true,
              () => false,
            ),
          { maxSessions: 50 },
        );
        if (sweep.checked > 0)
          log(
            'INFO',
            `fact-check: ${sweep.checked} session(s) checked, ${sweep.stale} with stale path references`,
          );
      }
    } catch (err) {
      log('WARN', `janitor failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  // Run once shortly after activation, then on the configured cadence.
  setTimeout(tick, 60_000);
  janitorTimer = setInterval(tick, days * 24 * 60 * 60 * 1000);
}

/** Live status bar states: compressing shows a spinner; error shows in red. */
function setStatusBarState(state: 'idle' | 'compressing' | 'error'): void {
  if (!statusBarItem) return;
  if (state === 'compressing') {
    statusBarItem.text = '$(loading~spin) MEM compressing…';
    statusBarItem.backgroundColor = undefined;
  } else if (state === 'error') {
    statusBarItem.text = '$(error) MEM error';
    statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
  } else {
    updateStatusBar();
    statusBarItem.backgroundColor = undefined;
  }
}

function updateStatusBar(): void {
  if (!statusBarItem) return;
  const stats = store.getStats();
  const cfg = getConfig();
  const glyph = fillGlyph(stats.totalSessions, cfg.maxStoredSessions);
  const health = computeHealth(store.getAllSessions());
  const captureState = capture?.eventCount > 0 ? '●' : '○';
  const scope = cfg.enterpriseMode ? 'enterprise' : cfg.scope;
  statusBarItem.text = `$(history) MEM ${captureState} ${glyph} ${health.score}`;
  statusBarItem.tooltip = [
    'GHCP-MEM',
    `${stats.workspaceSessions} session(s) in this workspace, ${stats.totalSessions} total`,
    `Memory health: ${health.score}/100`,
    `Scope: ${scope}`,
    `Capture: ${captureState === '●' ? 'active' : 'idle'}`,
    `Pending events: ${capture.eventCount}`,
    `Total redactions: ${stats.totalRedactions}`,
    'Click to capture a snapshot',
  ].join('\n');
}

/**
 * v1.16.0: resolve storage-encryption key material before store construction.
 *
 * Returns:
 *   - null                → encryption off, no encrypted data present (plaintext path)
 *   - {key, mode, salt}   → encryption active, verified against existing data
 *   - 'abort'             → key unavailable (user cancelled passphrase, keychain
 *                           failure); caller must NOT construct a writable store.
 *
 * Fail-closed rules:
 *   - A wrong passphrase re-prompts (3 attempts) — never returns a bad key.
 *   - Mode 'off' with encrypted data present prompts to decrypt-migrate; if
 *     the user declines we keep running ENCRYPTED (setting is flipped back)
 *     rather than orphaning the data.
 */
async function acquireStorageEncryption(
  context: vscode.ExtensionContext,
): Promise<{ key: Buffer; mode: EncryptionMode; salt?: Buffer } | null | 'abort'> {
  const cfg = getConfig();
  const encBlob = context.globalState.get<string>(DB_KEY_ENC_STATE);
  const hasEncryptedData = typeof encBlob === 'string' && encBlob.length > 0;

  // Verify a candidate key against existing encrypted data (if any).
  const keyOpens = (key: Buffer): boolean =>
    !hasEncryptedData || deserializeDb(encBlob as string, key) !== null;

  if (cfg.storageEncryption === 'os-keychain') {
    try {
      let hex = await context.secrets.get(ENC_SECRET_KEY);
      if (!hex) {
        hex = generateKey().toString('hex');
        await context.secrets.store(ENC_SECRET_KEY, hex);
        log('INFO', 'Storage encryption: generated new key in OS keychain.');
      }
      const key = Buffer.from(hex, 'hex');
      if (!keyOpens(key)) {
        void vscode.window.showErrorMessage(
          'GHCP-MEM: the OS-keychain key does not open the encrypted store (keychain reset, or store copied from another machine?). Running disabled to protect the data. Use "Restore From Backup..." with the original key, or "Clear All Stored Context" to start fresh.',
        );
        return 'abort';
      }
      return { key, mode: 'os-keychain' };
    } catch (err) {
      void vscode.window.showErrorMessage(
        `GHCP-MEM: OS keychain unavailable (${err instanceof Error ? err.message : String(err)}). Storage encryption cannot start; extension disabled this session.`,
      );
      return 'abort';
    }
  }

  if (cfg.storageEncryption === 'passphrase') {
    let saltHex = context.globalState.get<string>(ENC_SALT_STATE_KEY);
    if (!saltHex) {
      saltHex = generateSalt().toString('hex');
      await context.globalState.update(ENC_SALT_STATE_KEY, saltHex);
    }
    const salt = Buffer.from(saltHex, 'hex');
    for (let attempt = 1; attempt <= 3; attempt++) {
      const phrase = await vscode.window.showInputBox({
        prompt: hasEncryptedData
          ? 'GHCP-MEM: enter your storage-encryption passphrase'
          : 'GHCP-MEM: choose a storage-encryption passphrase (min 8 chars — if you forget it, the store is unrecoverable)',
        password: true,
        ignoreFocusOut: true,
        validateInput: (v) => (v.length >= 8 ? undefined : 'At least 8 characters'),
      });
      if (phrase === undefined) return 'abort'; // user cancelled
      const key = deriveKeyFromPassphrase(phrase, salt);
      if (keyOpens(key)) return { key, mode: 'passphrase', salt };
      void vscode.window.showWarningMessage(
        `GHCP-MEM: passphrase does not open the store (attempt ${attempt}/3).`,
      );
    }
    return 'abort';
  }

  // Mode 'off' — but encrypted data exists: never orphan it silently.
  if (hasEncryptedData) {
    const choice = await vscode.window.showWarningMessage(
      'GHCP-MEM: storage encryption was turned off, but the store is encrypted. Decrypt it back to plaintext?',
      {
        modal: true,
        detail: 'Choosing "Keep Encrypted" re-enables the previous encryption setting.',
      },
      'Decrypt to Plaintext',
      'Keep Encrypted',
    );
    const secretHex = await context.secrets.get(ENC_SECRET_KEY).then(
      (v) => v,
      () => undefined,
    );
    if (choice === 'Decrypt to Plaintext' && secretHex) {
      const key = Buffer.from(secretHex, 'hex');
      const parsed = deserializeDb<unknown>(encBlob as string, key);
      if (parsed) {
        await context.globalState.update('ghcpMem.contextDatabase', parsed);
        await context.globalState.update(DB_KEY_ENC_STATE, undefined);
        await context.secrets.delete(ENC_SECRET_KEY);
        log('INFO', 'Storage encryption: store decrypted back to plaintext.');
        return null;
      }
      void vscode.window.showErrorMessage(
        'GHCP-MEM: decryption failed — keeping the store encrypted. Re-enable ghcpMem.storageEncryption.',
      );
      return 'abort';
    }
    // Keep encrypted (or passphrase-mode data where we can't silently decrypt):
    // flip the setting back and resume with the previous mode.
    const mode: EncryptionMode = secretHex ? 'os-keychain' : 'passphrase';
    await vscode.workspace
      .getConfiguration('ghcpMem')
      .update('storageEncryption', mode, vscode.ConfigurationTarget.Global);
    if (secretHex) return { key: Buffer.from(secretHex, 'hex'), mode: 'os-keychain' };
    // Passphrase mode: fall through to a prompt on next activation path.
    const salt = context.globalState.get<string>(ENC_SALT_STATE_KEY);
    if (!salt) return 'abort';
    for (let attempt = 1; attempt <= 3; attempt++) {
      const phrase = await vscode.window.showInputBox({
        prompt: 'GHCP-MEM: enter your storage-encryption passphrase',
        password: true,
        ignoreFocusOut: true,
      });
      if (phrase === undefined) return 'abort';
      const key = deriveKeyFromPassphrase(phrase, Buffer.from(salt, 'hex'));
      if (deserializeDb(encBlob as string, key) !== null) {
        return { key, mode: 'passphrase', salt: Buffer.from(salt, 'hex') };
      }
    }
    return 'abort';
  }

  return null;
}

/**
 * v1.14.0 first-run offer: when the store is empty and the workspace is a
 * git repo, offer a one-click backfill from git history. Asked at most once
 * per repo (keyed on repoScope in globalState) so it never nags.
 */
async function maybeOfferGitHistorySeed(context: vscode.ExtensionContext): Promise<void> {
  try {
    if (store.getAllSessions().length > 0) return;
    const scope = await getRepoScope();
    if (!scope.id || scope.id === 'no-workspace') return;
    const key = `ghcpMem.gitSeedOffered.${scope.id}`;
    if (context.globalState.get<boolean>(key)) return;
    await context.globalState.update(key, true);
    const choice = await vscode.window.showInformationMessage(
      'GHCP-MEM: memory is empty, but your git history already holds months of decisions and fixes. Seed memory from it now? (~30s, fully local, redacted)',
      'Seed from Git History',
      'Not now',
    );
    if (choice === 'Seed from Git History') {
      await seedFromGitHistory(200);
    }
  } catch {
    /* first-run offer is best-effort — never surface errors on activation */
  }
}

/**
 * Mine the current repo's git log into redacted, deduped sessions.
 * Idempotent: seeded sessions carry deterministic content hashes, and
 * ContextStore.addSession dedups on contentHash — re-running is a no-op.
 */
async function seedFromGitHistory(maxCommits: number): Promise<void> {
  const wsF = vscode.workspace.workspaceFolders?.[0];
  if (!wsF) {
    vscode.window.showWarningMessage('GHCP-MEM: No workspace open.');
    return;
  }
  await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: 'GHCP-MEM: mining git history…',
      cancellable: false,
    },
    async (progress) => {
      let stdout: string;
      try {
        ({ stdout } = await execFileAsync('git', gitLogArgs(maxCommits), {
          cwd: wsF.uri.fsPath,
          maxBuffer: 32 * 1024 * 1024,
        }));
      } catch {
        vscode.window.showWarningMessage(
          'GHCP-MEM: `git log` failed — is this workspace a git repository?',
        );
        return;
      }
      const commits = parseGitLog(stdout);
      if (commits.length === 0) {
        vscode.window.showInformationMessage('GHCP-MEM: No commits found to seed from.');
        return;
      }
      progress.report({ message: `classifying ${commits.length} commits…` });
      const scope = await getRepoScope();
      const result = commitsToSessions(commits, {
        workspaceId: wsF.uri.toString(),
        workspaceName: wsF.name,
        repoScope: scope.id !== 'no-workspace' ? scope.id : undefined,
        repoScopeLabel: scope.label,
      });
      progress.report({ message: `storing ${result.sessions.length} sessions…` });
      const before = store.getAllSessions().length;
      // Oldest-first so the store's newest-wins ordering matches reality.
      for (const s of [...result.sessions].sort((a, b) => a.startTime - b.startTime)) {
        await store.addSession(s);
      }
      const added = store.getAllSessions().length - before;
      tree.refresh();
      updateStatusBar();
      const skipNote =
        result.commitsSkipped > 0 ? ` (${result.commitsSkipped} low-signal commits skipped)` : '';
      const redactNote =
        result.redactionCount > 0 ? ` ${result.redactionCount} secret(s) redacted.` : '';
      vscode.window.showInformationMessage(
        `GHCP-MEM: Seeded ${added} session(s) from ${result.commitsConsidered} commits${skipNote}.${redactNote} Try: @mem /search <topic>`,
      );
      if (added > 0) void recordSuccessAndMaybePromptForRating();
    },
  );
}

async function maybeShowPrivacyWizard(context: vscode.ExtensionContext): Promise<void> {
  const key = 'ghcpMem.privacyWizardCompleted';
  if (context.globalState.get<boolean>(key)) return;
  const choice = await vscode.window.showInformationMessage(
    'GHCP-MEM privacy setup can lock down capture, snippets, terminal commands, encryption at rest, and exports before you start.',
    'Run Privacy Wizard',
    'Later',
  );
  if (choice === 'Run Privacy Wizard') {
    await runPrivacyWizard(context);
  }
  await context.globalState.update(key, true);
}

async function runPrivacyWizard(context: vscode.ExtensionContext): Promise<void> {
  const cfg = vscode.workspace.getConfiguration('ghcpMem');
  const updates: Record<string, boolean> = {};
  const questions: Array<[string, string, boolean]> = [
    ['captureFileEdits', 'Capture file edits?', cfg.get('captureFileEdits', true)],
    ['captureDiagnostics', 'Capture diagnostics?', cfg.get('captureDiagnostics', true)],
    [
      'captureTerminalCommands',
      'Capture terminal commands?',
      cfg.get('captureTerminalCommands', true),
    ],
    [
      'captureCodeSnippets',
      'Store code snippets from edits?',
      cfg.get('captureCodeSnippets', true),
    ],
    ['allowMcpWriteAccess', 'Allow MCP write tools?', cfg.get('allowMcpWriteAccess', false)],
    ['allowTeamExport', 'Allow team export?', cfg.get('allowTeamExport', true)],
    [
      'previewBeforePersist',
      'Preview each memory before it is persisted?',
      cfg.get('previewBeforePersist', false),
    ],
  ];

  for (const [key, label, current] of questions) {
    const pick = await vscode.window.showQuickPick(
      [
        { label: 'Yes', value: true },
        { label: 'No', value: false },
      ],
      {
        title: label,
        placeHolder: current ? 'Currently enabled' : 'Currently disabled',
        ignoreFocusOut: true,
      },
    );
    if (!pick) continue;
    updates[key] = pick.value;
  }

  const enterprise = await vscode.window.showQuickPick(
    [
      { label: 'Enable enterprise mode', value: true },
      { label: 'Keep standard mode', value: false },
    ],
    {
      title: 'Enable strict enterprise mode?',
      placeHolder: cfg.get('enterpriseMode', false) ? 'Currently enabled' : 'Currently disabled',
      ignoreFocusOut: true,
    },
  );
  if (enterprise) updates.enterpriseMode = enterprise.value;

  // v1.18.3: encryption at rest is part of the wizard, not a buried setting.
  // Stored memory includes file names, decisions, and problem descriptions —
  // the recommended posture is the OS keychain, and declining leaves a
  // visible warning rather than a silent plaintext default.
  const encCurrent = cfg.get<string>('storageEncryption', 'off');
  const encPick = await vscode.window.showQuickPick(
    [
      {
        label: 'OS keychain (recommended)',
        description: 'AES-256-GCM; the key lives in the OS keychain, nothing extra to remember',
        value: 'os-keychain',
      },
      {
        label: 'Passphrase',
        description: 'AES-256-GCM with a scrypt-derived key — unrecoverable if forgotten',
        value: 'passphrase',
      },
      {
        label: 'Off',
        description: 'Store memory as plaintext JSON on this machine',
        value: 'off',
      },
    ],
    {
      title: 'Encrypt stored memory at rest?',
      placeHolder: `Currently: ${encCurrent}`,
      ignoreFocusOut: true,
    },
  );

  for (const [key, value] of Object.entries(updates)) {
    await cfg.update(key, value, vscode.ConfigurationTarget.Workspace);
  }

  const encFinal = encPick ? encPick.value : encCurrent;
  if (encPick && encPick.value !== encCurrent) {
    // Encryption is per-machine state, not per-workspace — Global target so
    // the same store (globalState + ~/.ghcp-mem mirror) has one posture.
    await cfg.update('storageEncryption', encPick.value, vscode.ConfigurationTarget.Global);
  }
  await context.globalState.update('ghcpMem.privacyWizardCompleted', true);

  if (encPick && encPick.value !== 'off' && encPick.value !== encCurrent) {
    const reload = await vscode.window.showInformationMessage(
      'GHCP-MEM: encryption enabled. It takes effect on reload — the existing plaintext store is migrated automatically.',
      'Reload Now',
      'Later',
    );
    if (reload === 'Reload Now') {
      await vscode.commands.executeCommand('workbench.action.reloadWindow');
      return;
    }
  } else if (encFinal === 'off') {
    void vscode.window.showWarningMessage(
      'GHCP-MEM: stored memory remains plaintext on this machine. Enable encryption anytime via the ghcpMem.storageEncryption setting or by re-running the Privacy Wizard.',
    );
  }
  vscode.window.showInformationMessage('GHCP-MEM: Privacy settings updated.');
}

async function recordSuccessAndMaybePromptForRating(): Promise<void> {
  if (!reviewStateStore || reviewPromptInFlight) return;
  const state = reviewStateStore.get<ReviewPromptState>(REVIEW_PROMPT_KEY) ?? {
    successes: 0,
    rated: false,
    doNotAskAgain: false,
  };
  if (state.rated || state.doNotAskAgain) return;

  state.successes += 1;
  await reviewStateStore.update(REVIEW_PROMPT_KEY, state);

  const now = Date.now();
  const cooldownActive =
    typeof state.lastPromptAt === 'number' && now - state.lastPromptAt < REVIEW_PROMPT_COOLDOWN_MS;
  const stats = store.getStats();
  const eligible =
    state.successes >= REVIEW_PROMPT_MIN_SUCCESSES &&
    stats.totalSessions >= REVIEW_PROMPT_MIN_SESSIONS &&
    !cooldownActive;
  if (!eligible) return;

  reviewPromptInFlight = true;
  try {
    const choice = await vscode.window.showInformationMessage(
      'Is GHCP-MEM helping your workflow? A Marketplace rating helps more developers discover it.',
      'Rate GHCP-MEM',
      'Later',
      "Don't Ask Again",
    );
    state.lastPromptAt = now;
    if (choice === 'Rate GHCP-MEM') {
      state.rated = true;
      await vscode.env.openExternal(vscode.Uri.parse(MARKETPLACE_REVIEW_URL));
    } else if (choice === "Don't Ask Again") {
      state.doNotAskAgain = true;
    }
    await reviewStateStore.update(REVIEW_PROMPT_KEY, state);
  } finally {
    reviewPromptInFlight = false;
  }
}

/** Collect what the diagnostics report needs. Reads only: nothing is written or sent. */
async function gatherDiagnostics(mcpServerPath: string): Promise<DiagnosticInputs> {
  const config = getConfig();
  const sharedPath = sharedStorePath();
  const shared = await readStoreFile(sharedPath, storageEncryptionActive?.key).catch(
    () => undefined,
  );
  let backups = 0;
  try {
    backups = (await fsSync.promises.readdir(path.join(path.dirname(sharedPath), 'backups')))
      .length;
  } catch {
    /* no backups yet */
  }
  const repo = getRepoScopeSync();
  const lmAny = vscode.lm as unknown as { registerMcpServerDefinitionProvider?: unknown };
  return {
    capture: { terminal: config.captureTerminalCommands, codeSnippets: config.captureCodeSnippets },
    persistence: {
      sessions: store.getAllSessions().length,
      lockedOut: store.isEncryptionLockedOut,
      encryption: storageEncryptionActive?.mode ?? 'off',
      sharedFile:
        shared === undefined || shared.status === 'missing'
          ? 'missing'
          : shared.status === 'ok'
            ? 'readable'
            : 'unreadable',
      backups,
      lastPersistedAt: shared?.status === 'ok' ? shared.db.lastUpdated : undefined,
    },
    retrieval: {
      mcpProviderAvailable: typeof lmAny.registerMcpServerDefinitionProvider === 'function',
      semantic: store.neural
        ? 'active'
        : semanticDisabledByEnv()
          ? 'disabled'
          : neuralAssetsPresent()
            ? 'installed-not-loaded'
            : 'not-installed',
    },
    scope: {
      id: repo.id,
      label: repo.label,
      fromGitRemote: repo.fromGitRemote,
      crossRepoRecall: config.mcpCrossRepoRecall,
    },
    policy: { state: store.orgPolicyState },
    egress: {
      enterpriseMode: config.enterpriseMode,
      allowed: modelEgressAllowed(config.enterpriseMode, config.allowModelEgress),
      telemetry: {
        requested: vscode.workspace.getConfiguration('ghcpMem').get<boolean>('otel.enabled', false),
        active: config.otel.enabled,
      },
    },
    mcp: await probeMcpServer({
      command: process.execPath,
      args: [mcpServerPath],
      // Inside VS Code, process.execPath is the editor binary; this runs it as plain Node.
      env: process.versions.electron ? { ...process.env, ELECTRON_RUN_AS_NODE: '1' } : process.env,
    }),
  };
}

/** The editor's current work: the branch, open files and workspace decide which memories are relevant. */
function currentTaskDescriptor(): TaskDescriptor {
  return {
    branch: store.getCurrentBranch(),
    workspaceName: vscode.workspace.workspaceFolders?.[0]?.name,
    openFiles: vscode.window.visibleTextEditors
      .filter((editor) => editor.document.uri.scheme === 'file')
      .map((editor) => vscode.workspace.asRelativePath(editor.document.uri, false)),
  };
}

async function writeStartupContext(): Promise<void> {
  const ws = vscode.workspace.workspaceFolders?.[0];
  if (!ws) return;
  const dir = vscode.Uri.joinPath(ws.uri, '.github', 'instructions');
  const file = vscode.Uri.joinPath(dir, 'session-memory.instructions.md');
  const contextText = provider.buildStartupContext(currentTaskDescriptor());

  // If there are no sessions yet, remove any stale file so Copilot doesn't
  // see outdated context from a previous install or workspace.
  if (!contextText) {
    try {
      await vscode.workspace.fs.delete(file);
    } catch {
      /* file may not exist, that's fine */
    }
    lastStartupContextHash = '';
    return;
  }

  const content = `---
applyTo: "**"
description: "Auto-generated session context from GHCP-MEM. Summaries of recent coding sessions for continuity."
---

${contextText}
`;
  // Skip the write if content hasn't changed — avoids unnecessary file churn
  // and git-dirty noise on every compression pass.
  const contentHash = crypto.createHash('sha256').update(content).digest('hex');
  if (contentHash === lastStartupContextHash) return;
  try {
    await vscode.workspace.fs.createDirectory(dir);
    await vscode.workspace.fs.writeFile(file, Buffer.from(content, 'utf-8'));
    lastStartupContextHash = contentHash;
    // Ensure the auto-generated file is git-ignored so it is never committed.
    await ensureGitIgnored(ws.uri, '.github/instructions/session-memory.instructions.md');
    log(
      'INFO',
      `Startup context written: ${contextText.split('###').length - 1} session(s) injected.`,
    );
  } catch (err) {
    log(
      'ERROR',
      `writeStartupContext failed — Copilot will not have prior session context: ${err}`,
    );
  }
}

/** Write session context into CLAUDE.md and .cursor/rules for cross-editor continuity. */
async function writeCrossEditorContext(): Promise<void> {
  // Disabling the setting passes empty context, which strips any managed block already written.
  const contextText = getConfig().crossEditorContextFiles
    ? provider.buildStartupContext(currentTaskDescriptor())
    : '';
  const ws = vscode.workspace.workspaceFolders?.[0];
  if (!ws) return;

  const START = '<!-- GHCP-MEM:START -->';
  const END = '<!-- GHCP-MEM:END -->';
  // When there's nothing to inject, remove any previously-written block so a
  // deleted rules file / cleared store doesn't leave stale guidance behind.
  const block = contextText ? `${START}\n${contextText}\n${END}` : '';

  const targets: [vscode.Uri, string][] = [
    [vscode.Uri.joinPath(ws.uri, 'CLAUDE.md'), 'CLAUDE.md'],
    [vscode.Uri.joinPath(ws.uri, '.cursor', 'rules'), '.cursor/rules'],
  ];

  const contentHash = crypto.createHash('sha256').update(contextText).digest('hex');
  if (contentHash === lastClaudeMdHash) return;

  for (const [fileUri, gitIgnorePath] of targets) {
    try {
      let existing = '';
      try {
        existing = Buffer.from(await vscode.workspace.fs.readFile(fileUri)).toString('utf-8');
      } catch {}
      const startIdx = existing.indexOf(START);
      const endIdx = existing.indexOf(END);
      let updated: string;
      if (startIdx !== -1 && endIdx !== -1) {
        // Replace (or, when block is empty, strip) the managed region.
        const before = existing.slice(0, startIdx);
        const after = existing.slice(endIdx + END.length);
        updated = block ? before + block + after : (before + after).replace(/\n{3,}/g, '\n\n');
      } else if (block) {
        updated = existing ? `${existing}\n\n${block}\n` : `${block}\n`;
      } else {
        continue; // nothing to write and no existing block to strip.
      }
      const dir = vscode.Uri.joinPath(fileUri, '..');
      await vscode.workspace.fs.createDirectory(dir);
      await vscode.workspace.fs.writeFile(fileUri, Buffer.from(updated, 'utf-8'));
      await ensureGitIgnored(ws.uri, gitIgnorePath);
    } catch (err) {
      log('WARN', `Could not write cross-editor context to ${gitIgnorePath}: ${err}`);
    }
  }
  lastClaudeMdHash = contentHash;
}

/**
 * Watch the team-shared project-rules file so hand-edits (or edits from
 * another tool / teammate's pull) refresh the in-memory cache and rewrite the
 * generated context. The rules file itself is committed; only the generated
 * files it feeds are gitignored, so this never creates a write loop.
 */
function watchProjectRules(context: vscode.ExtensionContext): void {
  const ws = vscode.workspace.workspaceFolders?.[0];
  if (!ws) return;
  const pattern = new vscode.RelativePattern(ws, '.github/memory/rules.md');
  const watcher = vscode.workspace.createFileSystemWatcher(pattern);
  const onChange = async () => {
    await provider.refreshProjectRules();
    if (!getConfig().autoInjectStartupContext) return;
    await writeStartupContext();
    await writeCrossEditorContext();
  };
  watcher.onDidCreate(() => void onChange());
  watcher.onDidChange(() => void onChange());
  watcher.onDidDelete(() => void onChange());
  context.subscriptions.push(watcher);
}

/** Append `entry` to the workspace .gitignore if it isn't already listed. */
async function ensureGitIgnored(wsRoot: vscode.Uri, entry: string): Promise<void> {
  try {
    const gitignoreUri = vscode.Uri.joinPath(wsRoot, '.gitignore');
    let existing = '';
    try {
      existing = Buffer.from(await vscode.workspace.fs.readFile(gitignoreUri)).toString('utf-8');
    } catch {
      // File doesn't exist yet — we'll create it.
    }
    const lines = existing.split('\n').map((l) => l.trim());
    if (lines.includes(entry)) return;
    const updated =
      existing.endsWith('\n') || existing === ''
        ? existing + entry + '\n'
        : existing + '\n' + entry + '\n';
    await vscode.workspace.fs.writeFile(gitignoreUri, Buffer.from(updated, 'utf-8'));
  } catch {
    // Non-fatal — ignore FS errors in restricted sandboxes.
  }
}

// ── v1.13.0 helpers: per-repo memory commands ─────────────────────────────

/**
 * Return every session whose repoScope matches the current workspace's repo.
 * Returns `null` (not `[]`) if the current workspace isn't a git repo — lets
 * callers distinguish "no repo here" from "this repo has no memory yet".
 *
 * Legacy sessions captured before `repoScope` was stamped fall back to a
 * `workspaceId` match so they aren't silently hidden — same heuristic the
 * search path uses.
 */
async function getCurrentRepoSessions(store: ContextStore): Promise<CompressedSession[] | null> {
  const wsF = vscode.workspace.workspaceFolders?.[0];
  if (!wsF) return null;
  const scope = await getRepoScope();
  if (!scope.id || scope.id === 'no-workspace') return null;
  const wsUri = wsF.uri.toString();
  const all = store.getAllSessions();
  return all.filter((s) => {
    if (s.repoScope) return s.repoScope === scope.id;
    // Legacy fallback: pre-repoScope sessions match by workspaceId.
    return s.workspaceId === wsUri;
  });
}
