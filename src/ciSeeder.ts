#!/usr/bin/env node
/**
 * GHCP-MEM CI Seeder — headless CLI for pre-populating memory from CI/CD pipelines.
 *
 * Reads a JSON memory payload from stdin, applies redaction, and merges into
 * ~/.ghcp-mem/sessions.json so that the next time a developer opens VS Code,
 * their AI assistant already has context from the live production environment,
 * infrastructure changes, or staging test results.
 *
 * Usage:
 *   echo '{"sessions": [...], "observations": [...]}' | node out/ciSeeder.js
 *
 * Example GitHub Actions workflow:
 *   - name: Seed GHCP-MEM with prod context
 *     run: |
 *       gh release view prod --json body -q .body | \
 *       jq '{sessions: [.prod_summary], observations: .prod_alerts}' | \
 *       node ciSeeder.js
 *
 * Returns:
 *   - Exit code 0: success
 *   - Exit code 1: stdin parse error, redaction failure, or write error
 */

import { promises as fs } from 'fs';
import { createHash, randomUUID } from 'crypto';
import { printCliInfo } from './cliInfo';
import { redact } from './redactor';
import { sharedStorePath, withFileLock, writeStoreFileAtomic } from './storeFile';
import {
  isEncryptedEnvelope,
  deserializeDb,
  serializeDb,
  parseEnvelopeHeader,
} from './storageCrypto';
import type { ContextDatabase, CompressedSession, ObservationType } from './types';
import { dirname } from 'node:path';
import { verifyCheckpoint } from './agentCheckpoint';

interface CISeedPayload {
  /** Sessions to merge into the local store. */
  sessions: Partial<CompressedSession>[];
  /** Free-form observations (e.g., prod alerts, infrastructure notes) to be tagged for later retrieval. */
  observations?: string[];
  /** Label for this seed (e.g., "prod-alert", "staging-test", "infra-change"). */
  seedLabel?: string;
  /** Stable CI execution id; replays of the same observations are deduplicated. */
  seedRunId?: string;
}

async function main(): Promise<void> {
  if (
    printCliInfo(process.argv.slice(2), {
      name: 'ghcp-mem-ci-seed',
      tagline: 'GHCP-MEM CI memory seeder',
      usage: [
        '  cat seed.json | ghcp-mem-ci-seed   Merge sessions from stdin into the store',
        '  ghcp-mem-ci-seed --version         Print version',
        '  ghcp-mem-ci-seed --help            Show this help',
      ],
      env: [
        '  GHCP_MEM_STORE_PATH=<path>         Override ~/.ghcp-mem/sessions.json',
        '  GHCP_MEM_KEY=<64 hex chars>        Encrypt/decrypt an encrypted store',
        '  GHCP_MEM_SEED_RUN_ID=<stable id>   Dedupe retries of the SAME payload',
        '                                     (observation ids include position:',
        '                                     a reordered payload re-seeds).',
      ],
    })
  )
    return;
  try {
    // Read stdin
    const lines: string[] = [];
    process.stdin.setEncoding('utf-8');

    for await (const chunk of process.stdin) {
      lines.push(chunk);
      if (
        lines.reduce((bytes, line) => bytes + Buffer.byteLength(line, 'utf8'), 0) >
        4 * 1024 * 1024
      )
        throw new Error('Seed payload exceeds 4 MiB');
    }

    const jsonStr = lines.join('');
    if (!jsonStr.trim()) {
      console.error('[GHCP-MEM-CI] No input from stdin.');
      process.exit(1);
    }

    let payload: CISeedPayload;
    try {
      payload = JSON.parse(jsonStr);
    } catch (err) {
      console.error(`[GHCP-MEM-CI] Failed to parse stdin JSON: ${err}`);
      process.exit(1);
    }

    if (!payload.sessions || !Array.isArray(payload.sessions)) {
      console.error('[GHCP-MEM-CI] Payload must have a "sessions" array.');
      process.exit(1);
    }
    const rawSeedRunId = payload.seedRunId ?? process.env.GHCP_MEM_SEED_RUN_ID;
    if (
      rawSeedRunId !== undefined &&
      (typeof rawSeedRunId !== 'string' || !rawSeedRunId.trim() || rawSeedRunId.length > 300)
    ) {
      throw new Error('seedRunId must be a non-empty string of at most 300 characters');
    }
    const seedRunId = typeof rawSeedRunId === 'string' ? rawSeedRunId.trim() : undefined;

    const storePath = process.env.GHCP_MEM_STORE_PATH ?? sharedStorePath();
    const storeDir = dirname(storePath);
    // The whole read-merge-write runs under the store lock, so a concurrent MCP or
    // VS Code write is merged with this seed instead of being overwritten by it.
    await withFileLock(storePath, async () => {
      let db: ContextDatabase;
      // v1.16.0: the store may be an encrypted envelope (ghcpMem.storageEncryption).
      // Never clobber it with plaintext: with GHCP_MEM_KEY we decrypt-merge-reencrypt;
      // without it we abort loudly so a CI misconfiguration can't destroy data.
      let encKey: Buffer | undefined;
      let encMode: 'os-keychain' | 'passphrase' | undefined;
      let encSalt: Buffer | undefined;
      try {
        const content = await fs.readFile(storePath, 'utf-8');
        if (isEncryptedEnvelope(content)) {
          const hex = process.env.GHCP_MEM_KEY?.trim();
          encKey = hex && /^[0-9a-f]{64}$/i.test(hex) ? Buffer.from(hex, 'hex') : undefined;
          const parsed = encKey ? deserializeDb<ContextDatabase>(content, encKey) : null;
          if (!parsed) {
            // Thrown, not exited: the store lock must be released before the process ends.
            throw new Error(
              'sessions.json is encrypted but GHCP_MEM_KEY is missing or wrong. Refusing to overwrite.',
            );
          }
          const header = parseEnvelopeHeader(content);
          encMode = header?.mode;
          encSalt = header?.salt ? Buffer.from(header.salt, 'hex') : undefined;
          db = parsed;
        } else {
          db = JSON.parse(content);
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT')
          throw new Error('Existing store is unreadable; refusing to overwrite');
        db = { version: 1, sessions: [], lastUpdated: Date.now(), observations: [] };
      }

      if (!Array.isArray(db.sessions))
        throw new Error('Existing store has an invalid sessions array');
      if (!db.observations) db.observations = [];
      if (!db.version) db.version = 1;
      if (!db.lastUpdated) db.lastUpdated = Date.now();
      const tombstoned = new Set((db.tombstones ?? []).map((t) => t.id));

      // Process and merge sessions
      const seedLabel = payload.seedLabel ?? 'ci-seed';
      let mergedCount = 0;

      for (const sess of payload.sessions) {
        if (sess.checkpoint) {
          const checked = verifyCheckpoint(sess.checkpoint, {
            repoScope: sess.repoScope ?? sess.checkpoint.repoScope,
            commit: sess.checkpoint.commit,
          });
          if (!checked.valid) throw new Error(`Invalid checkpoint: ${checked.reason}`);
          if (
            process.env.GHCP_MEM_REPO_SCOPE &&
            sess.checkpoint.repoScope !== process.env.GHCP_MEM_REPO_SCOPE
          )
            throw new Error('Checkpoint repository does not match configured scope');
        }
        // Validate and sanitize
        if (!sess.id) sess.id = randomUUID();
        // A memory deleted in any writer must not return through a seed.
        if (tombstoned.has(sess.id)) continue;
        if (!sess.workspaceId) sess.workspaceId = 'ci-' + randomUUID().slice(0, 8);
        if (!sess.workspaceName) sess.workspaceName = 'CI/CD Pipeline';
        if (!sess.startTime) sess.startTime = Date.now();
        if (!sess.endTime) sess.endTime = Date.now();
        if (!sess.summary) sess.summary = seedLabel;
        if (!sess.observationType) sess.observationType = 'deployment' as ObservationType;
        if (!sess.keyFiles) sess.keyFiles = [];
        if (!sess.keyTopics) sess.keyTopics = [];
        if (!sess.decisions) sess.decisions = [];
        if (!sess.problemsSolved) sess.problemsSolved = [];
        if (!sess.userTags) sess.userTags = [];
        if (!sess.redactionCount) sess.redactionCount = 0;

        // Redact summary and topics
        const redactOpts = { redactSecrets: true, honorPrivateTags: true };
        const sanitizedSummary = redact(sess.summary ?? '', redactOpts);
        sess.summary = sanitizedSummary.text;
        sess.redactionCount = (sess.redactionCount ?? 0) + sanitizedSummary.redactionCount;

        sess.keyTopics = sess.keyTopics!.map((t) => redact(t, redactOpts).text);
        sess.keyFiles = sess.keyFiles!.map((f) => redact(f, redactOpts).text);
        sess.decisions = sess.decisions!.map((d) => redact(d, redactOpts).text);
        sess.problemsSolved = sess.problemsSolved!.map((p) => redact(p, redactOpts).text);

        // Tag with seed label for easy filtering
        if (!sess.userTags!.includes(seedLabel)) {
          sess.userTags!.push(seedLabel);
        }

        // Deduplicate by content hash
        const hash = sess.contentHash ?? generateContentHash(sess as CompressedSession);
        const isDuplicate = db.sessions.some((s) => s.contentHash === hash || s.id === sess.id);

        if (!isDuplicate) {
          db.sessions.push(sess as CompressedSession);
          mergedCount++;
        }
      }

      // Merge observations (free-form text to be indexed)
      if (payload.observations && Array.isArray(payload.observations)) {
        const existingObservationIds = new Set(
          db.observations!.map((observation) => observation.id),
        );
        for (const [index, obs] of payload.observations.entries()) {
          const redacted = redact(obs, { redactSecrets: true, honorPrivateTags: true });
          const id = seedRunId
            ? `seed-${createHash('sha256')
                .update(JSON.stringify([seedLabel, seedRunId, index, redacted.text]))
                .digest('hex')}`
            : randomUUID();
          if (existingObservationIds.has(id)) continue;
          db.observations!.push({
            id,
            text: redacted.text,
            seedLabel,
            capturedAt: new Date().toISOString(),
            redactionCount: redacted.redactionCount,
          });
          existingObservationIds.add(id);
        }
      }

      // Write back to disk
      try {
        await fs.mkdir(storeDir, { recursive: true });
        await fs.chmod(storeDir, 0o700);
      } catch {
        // ignore
      }

      await writeStoreFileAtomic(storePath, serializeDb(db, encKey, encMode, encSalt));

      try {
        await fs.chmod(storePath, 0o600);
      } catch {
        // ignore
      }

      console.log(`[GHCP-MEM-CI] Seeded ${mergedCount} session(s) into ${storePath}`);
    });
    process.exit(0);
  } catch (err) {
    console.error(`[GHCP-MEM-CI] Fatal error: ${err}`);
    process.exit(1);
  }
}

/**
 * Generate a simple content hash from session fields.
 * Matches the logic in types.ts for consistency.
 */
function generateContentHash(session: CompressedSession): string {
  const { createHash } = require('crypto') as typeof import('crypto');
  const content = [
    session.summary,
    session.keyFiles?.join('|') ?? '',
    session.decisions?.join('|') ?? '',
    session.keyTopics?.join('|') ?? '',
  ].join('\n');
  return createHash('sha256').update(content).digest('hex');
}

main().catch((err) => {
  console.error(`[GHCP-MEM-CI] Uncaught error: ${err}`);
  process.exit(1);
});
