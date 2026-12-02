import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { generateKey, serializeDb, deserializeDb, isEncryptedEnvelope } from '../storageCrypto';
import {
  runCall,
  _setNeuralStateForTest,
  searchSessions,
  timelineSessions,
  validateLauncherIdentity,
  TOOLS,
  redactPersistedStrings,
} from '../mcpServer';
import { defaultPolicy } from '../orgPolicy';
import { ReadContext } from '../readAuthorization';
import { deriveRepoScopeFromDirectory } from '../repoScopeCore';
import { semanticTextSignature } from '../textSignature';
import { estimatedContextTokens } from '../contextBudget';

test('mcpServer — launcher identity is validated before serving requests', () => {
  assert.equal(validateLauncherIdentity('claude:reviewer'), 'claude:reviewer');
  assert.equal(validateLauncherIdentity(undefined), undefined);
  assert.throws(() => validateLauncherIdentity('reviewer'), /expected "<kind>:<name>"/);
});

test('mcpServer — malformed launcher identity exits before JSON-RPC startup', () => {
  const child = spawnSync(process.execPath, [join(__dirname, '..', 'mcpServer.js')], {
    input: `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2026-07-28' },
    })}\n`,
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, GHCP_MEM_AGENT_ID: 'reviewer' },
  });
  assert.equal(child.status, 1);
  assert.equal(child.stdout, '');
  assert.match(child.stderr, /invalid GHCP_MEM_AGENT_ID.*kind>:<name/);
  assert.doesNotMatch(child.stderr, /listening on stdio/);
});

test('mcpServer — --version and --help work without stdio startup or launcher identity', () => {
  const server = join(__dirname, '..', 'mcpServer.js');
  const env = { ...process.env, GHCP_MEM_AGENT_ID: 'not-an-identity' };
  const version = spawnSync(process.execPath, [server, '--version'], {
    encoding: 'utf8',
    timeout: 10000,
    env,
  });
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+$/);
  assert.equal(version.stderr, '');

  const help = spawnSync(process.execPath, [server, '--help'], {
    encoding: 'utf8',
    timeout: 10000,
    env,
  });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /GHCP_MEM_AGENT_ID=kind:name/);
  assert.match(help.stdout, /27 tools, 5 resources, 4 prompts/);
  assert.equal(help.stderr, '');
});

test('mcpServer — GHCP_MEM_KEY encrypts a newly created store and fails closed on wrong key', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghcp-mem-mcp-newenc-'));
  const file = join(dir, 'sessions.json');
  const rightKey = generateKey().toString('hex');
  const wrongKey = generateKey().toString('hex');
  try {
    const storeRes = runMcp(
      mcpEnv({
        GHCP_MEM_STORE_PATH: file,
        GHCP_MEM_ALLOW_MCP_WRITE: 'true',
        GHCP_MEM_READONLY: 'false',
        GHCP_MEM_KEY: rightKey,
      }),
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            name: 'ghcpMem_store',
            arguments: { summary: 'encrypted bootstrap secret note' },
          },
        },
      ],
    );
    assert.ok(JSON.parse(storeRes.get(1).result.content[0].text).stored);
    const raw = readFileSync(file, 'utf8');
    assert.ok(
      isEncryptedEnvelope(raw),
      'newly created store must be encrypted when GHCP_MEM_KEY is set',
    );
    assert.ok(!raw.includes('encrypted bootstrap secret note'), 'plaintext leaked to disk');

    const badRead = runMcp(
      mcpEnv({
        GHCP_MEM_STORE_PATH: file,
        GHCP_MEM_ALLOW_MCP_WRITE: 'true',
        GHCP_MEM_READONLY: 'false',
        GHCP_MEM_KEY: wrongKey,
      }),
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'ghcpMem_search', arguments: { query: 'encrypted bootstrap' } },
        },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'ghcpMem_store', arguments: { summary: 'must be suspended' } },
        },
      ],
    );
    assert.equal(JSON.parse(badRead.get(1).result.content[0].text).count, 0);
    assert.match(badRead.get(2).error?.message ?? '', /writes are suspended/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function mkSession(o: any = {}) {
  return {
    id: o.id ?? Math.random().toString(36).slice(2),
    workspaceId: 'ws',
    workspaceName: 'ws',
    startTime: o.startTime ?? Date.now() - 1000,
    endTime: o.endTime ?? Date.now(),
    summary: o.summary ?? 'demo',
    observationType: o.observationType ?? 'feature',
    keyFiles: o.keyFiles ?? ['a.ts'],
    keyTopics: o.keyTopics ?? ['x'],
    decisions: o.decisions ?? [],
    problemsSolved: o.problemsSolved ?? [],
    userTags: o.userTags ?? [],
    redactionCount: 0,
    rawEventCount: 0,
  };
}

test('mcpServer — TOOLS catalog exposes the full surface', () => {
  const names = TOOLS.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'ghcpMem_cancel_task',
    'ghcpMem_checkpoint',
    'ghcpMem_compile',
    'ghcpMem_compile_context',
    'ghcpMem_complete_task',
    'ghcpMem_conflicts',
    'ghcpMem_delete',
    'ghcpMem_entity',
    'ghcpMem_explain',
    'ghcpMem_get',
    'ghcpMem_graph',
    'ghcpMem_knowledge_graph',
    'ghcpMem_lessons',
    'ghcpMem_lineage',
    'ghcpMem_purge_task',
    'ghcpMem_recent',
    'ghcpMem_record_outcome',
    'ghcpMem_resume',
    'ghcpMem_route',
    'ghcpMem_search',
    'ghcpMem_set_lifecycle',
    'ghcpMem_snippets',
    'ghcpMem_start_task',
    'ghcpMem_store',
    'ghcpMem_task_status',
    'ghcpMem_timeline',
    'ghcpMem_update_task',
  ]);
});

test('mcpServer — searchSessions ranks exact topic match above noise', () => {
  const db = {
    version: 2,
    lastUpdated: Date.now(),
    sessions: [
      mkSession({ summary: 'authentication rework', keyTopics: ['auth'] }),
      mkSession({ summary: 'ui tweaks', keyTopics: ['colors'] }),
    ],
  };
  const hits = searchSessions(db, 'authentication', {}, 5);
  assert.ok(hits.length >= 1);
  assert.match(hits[0].summary, /authentication/);
});

test('mcpServer — searchSessions respects type filter', () => {
  const db = {
    version: 2,
    lastUpdated: Date.now(),
    sessions: [
      mkSession({ summary: 'bug', observationType: 'bugfix' }),
      mkSession({ summary: 'feat', observationType: 'feature' }),
    ],
  };
  const hits = searchSessions(db, '', { type: 'bugfix' }, 5);
  assert.ok(hits.every((h) => h.observationType === 'bugfix'));
});

test('mcpServer — searchSessions respects sinceDays filter', () => {
  const db = {
    version: 2,
    lastUpdated: Date.now(),
    sessions: [
      mkSession({ summary: 'old', endTime: Date.now() - 40 * 24 * 60 * 60 * 1000 }),
      mkSession({ summary: 'new' }),
    ],
  };
  const hits = searchSessions(db, '', { sinceDays: 7 }, 5);
  assert.ok(hits.every((h) => h.summary !== 'old'));
});

test('mcpServer — timelineSessions returns most recent first', () => {
  const now = Date.now();
  const db = {
    version: 2,
    lastUpdated: now,
    sessions: [
      mkSession({ id: 'old', summary: 'old', endTime: now - 3 * 24 * 60 * 60 * 1000 }),
      mkSession({ id: 'mid', summary: 'mid', endTime: now - 2 * 24 * 60 * 60 * 1000 }),
      mkSession({ id: 'new', summary: 'new', endTime: now - 1 * 24 * 60 * 60 * 1000 }),
    ],
  };
  const hits = timelineSessions(db as any, 7, 2);
  assert.equal(hits.length, 2);
  assert.equal(hits[0].id, 'new');
  assert.equal(hits[1].id, 'mid');
});

// ---------------------------------------------------------------------------
// v1.10.2 — MCP write path redaction (ghcpMem_store no longer persists raw).
// Before v1.10.2 the MCP `ghcpMem_store` handler took external-client input
// (Cursor / Claude Desktop / Cline) verbatim and pushed it into sessions.json,
// bypassing every secret rule that the in-process VS Code surface enforces.
// These tests pin the new behaviour: the same redactor that protects the
// in-process write surface also gates every MCP write.
// ---------------------------------------------------------------------------

test('mcpServer.redactPersistedStrings — masks an AWS key in summary', () => {
  const { redacted, count } = redactPersistedStrings({
    summary: 'Set AKIAIOSFODNN7EXAMPLE on the build runner',
    keyFiles: ['ci/setup.sh'],
  });
  assert.match(redacted.summary as string, /\[REDACTED:aws-access-key\]/);
  assert.deepEqual(redacted.keyFiles, ['ci/setup.sh']);
  assert.ok(count >= 1, 'redactionCount should reflect the AWS hit');
});

test('mcpServer.redactPersistedStrings — masks sk-proj keys and unknown high-entropy tokens', () => {
  // v1.25.0 review finding: sk-proj keys stored through MCP survived redaction.
  // Two layers now stop this: the widened openai-key rule, and entropy
  // detection being unconditionally on at the MCP persist boundary.
  const projKey = 'sk-proj-' + 'x7K2mQ9pL4nR8vT3wY6zB1cD5fG0hJ_aS-dF9gH2jK4lM6nP8qR0sT2uV4wX6yZ8';
  const unknownFormat = 'xq_' + 'Zk9mP2vQ8rT4wY7nB3cJ6fH1gL5dS0aXe9uI4oK8pM2tR6yV';
  const { redacted, count } = redactPersistedStrings({
    summary: `rotated ${projKey} in staging`,
    decisions: [`park ${unknownFormat} in the vault`],
  });
  assert.doesNotMatch(redacted.summary as string, /sk-proj/, 'sk-proj key leaked');
  assert.match(redacted.summary as string, /\[REDACTED:openai-key\]/);
  const decs = redacted.decisions as string[];
  assert.doesNotMatch(decs[0], /xq_Zk9mP2vQ8rT4wY7nB3cJ6fH1gL5dS0aXe9uI4oK8pM2tR6yV/);
  assert.match(decs[0], /\[REDACTED:high-entropy\]/, 'entropy net must be on at the MCP boundary');
  assert.ok(count >= 2);
});

test('mcpServer.redactPersistedStrings — masks secrets inside an array', () => {
  const { redacted, count } = redactPersistedStrings({
    summary: 'innocent',
    decisions: [
      'use bcrypt cost 12',
      'rotate ghp_1234567890abcdefghijklmnopqrstuvwxyzAB last sprint',
    ],
  });
  const decs = redacted.decisions as string[];
  assert.equal(decs[0], 'use bcrypt cost 12');
  assert.match(decs[1], /\[REDACTED:github-token\]/);
  assert.ok(count >= 1);
});

test('mcpServer.redactPersistedStrings — pass-through preserves clean input + 0 count', () => {
  const { redacted, count } = redactPersistedStrings({
    summary: 'refactor cart checkout',
    keyFiles: ['src/cart.ts'],
    keyTopics: ['cart'],
    decisions: ['extract usePricing()'],
    problemsSolved: ['shipping address race'],
    userTags: ['demo'],
  });
  assert.equal(count, 0);
  assert.equal(redacted.summary, 'refactor cart checkout');
  assert.deepEqual(redacted.keyTopics, ['cart']);
});

test('mcpServer.redactPersistedStrings — drops non-string array entries', () => {
  const { redacted } = redactPersistedStrings({
    decisions: ['fine', 42, null, undefined, 'also fine'] as unknown as string[],
  });
  // Implementation skips non-strings rather than passing them through —
  // protects against MCP clients sending malformed array items.
  assert.deepEqual(redacted.decisions, ['fine', 'also fine']);
});

test('MCP writes preserve encryption and fail closed without a key', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-security-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const key = generateKey();
  const file = join(directory, 'sessions.json');
  const original = serializeDb(
    { version: 2, sessions: [mkSession({ id: 'original' })], lastUpdated: 0 },
    key,
    'passphrase',
    Buffer.alloc(16, 1),
  );
  const request =
    JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'ghcpMem_store', arguments: { summary: 'new memory' } },
    }) + '\n';
  for (const suppliedKey of ['', generateKey().toString('hex'), key.toString('hex')]) {
    writeFileSync(file, original);
    const child = spawnSync(process.execPath, [join(__dirname, '..', 'mcpServer.js')], {
      input: request,
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        GHCP_MEM_STORE_PATH: file,
        GHCP_MEM_ALLOW_MCP_WRITE: 'true',
        GHCP_MEM_READONLY: 'false',
        GHCP_MEM_KEY: suppliedKey,
        GHCP_MEM_ALLOW_CROSS_REPO: 'true',
      },
    });
    assert.equal(child.status, 0, child.stderr);
    const after = readFileSync(file, 'utf8');
    assert.ok(isEncryptedEnvelope(after));
    if (suppliedKey !== key.toString('hex')) {
      assert.equal(after, original);
      assert.ok(JSON.parse(child.stdout).error);
    } else {
      const decoded = deserializeDb<{ sessions: { id: string }[] }>(after, key);
      assert.equal(decoded?.sessions.length, 2);
      assert.equal(JSON.parse(after).mode, 'passphrase');
      assert.equal(JSON.parse(after).salt, Buffer.alloc(16, 1).toString('hex'));
    }
  }
});

test('MCP delete rejects absent and ambiguous ids without changing the store', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-delete-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'sessions.json');
  const original = JSON.stringify({
    version: 2,
    sessions: [mkSession({ id: 'shared-one' }), mkSession({ id: 'shared-two' })],
    lastUpdated: 0,
  });
  for (const args of [{}, { id: '' }, { id: ' ' }, { id: 'shared-' }]) {
    writeFileSync(file, original);
    const child = spawnSync(process.execPath, [join(__dirname, '..', 'mcpServer.js')], {
      input:
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'ghcpMem_delete', arguments: args },
        }) + '\n',
      encoding: 'utf8',
      timeout: 10000,
      env: {
        ...process.env,
        GHCP_MEM_STORE_PATH: file,
        GHCP_MEM_ALLOW_CROSS_REPO: 'true',
        GHCP_MEM_ALLOW_MCP_WRITE: 'true',
        GHCP_MEM_READONLY: 'false',
      },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.ok(JSON.parse(child.stdout).error);
    assert.equal(readFileSync(file, 'utf8'), original);
  }
});

test('MCP delete leaves a tombstone so a stale mirror cannot restore the session', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-tombstone-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'sessions.json');
  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      sessions: [mkSession({ id: 'gone-soon' }), mkSession({ id: 'kept' })],
      lastUpdated: 0,
    }),
  );
  const child = spawnSync(process.execPath, [join(__dirname, '..', 'mcpServer.js')], {
    input:
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ghcpMem_delete', arguments: { id: 'gone-soon' } },
      }) + '\n',
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      GHCP_MEM_STORE_PATH: file,
      GHCP_MEM_ALLOW_CROSS_REPO: 'true',
      GHCP_MEM_ALLOW_MCP_WRITE: 'true',
      GHCP_MEM_READONLY: 'false',
    },
  });
  assert.equal(child.status, 0, child.stderr);
  const stored = JSON.parse(readFileSync(file, 'utf8'));
  assert.deepEqual(
    stored.sessions.map((s: { id: string }) => s.id),
    ['kept'],
  );
  assert.deepEqual(
    stored.tombstones.map((t: { id: string }) => t.id),
    ['gone-soon'],
  );
});

test('MCP timeline excludes retracted records', () => {
  const db = {
    version: 2,
    lastUpdated: 0,
    sessions: [{ ...mkSession(), retracted: true }, mkSession({ id: 'visible' })],
  };
  assert.deepEqual(
    timelineSessions(db).map((session) => session.id),
    ['visible'],
  );
});

test('MCP serializes pipelined writes and hides retractions on every ordinary read', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-pipeline-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'sessions.json');
  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      sessions: [{ ...mkSession({ id: 'withdrawn' }), retracted: true }],
      lastUpdated: 0,
    }),
  );
  const calls = [
    { name: 'ghcpMem_store', arguments: { summary: 'first' } },
    { name: 'ghcpMem_store', arguments: { summary: 'second' } },
    { name: 'ghcpMem_recent', arguments: {} },
    { name: 'ghcpMem_get', arguments: { id: 'withdrawn' } },
  ];
  const input =
    calls
      .map((params, index) =>
        JSON.stringify({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params }),
      )
      .join('\n') + '\n';
  const child = spawnSync(process.execPath, [join(__dirname, '..', 'mcpServer.js')], {
    input,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      GHCP_MEM_STORE_PATH: file,
      GHCP_MEM_ALLOW_CROSS_REPO: 'true',
      GHCP_MEM_ALLOW_MCP_WRITE: 'true',
      GHCP_MEM_READONLY: 'false',
    },
  });
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).sessions.length, 3);
  const replies = child.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  assert.equal(JSON.parse(replies[2].result.content[0].text).count, 2);
  assert.ok(JSON.parse(replies[3].result.content[0].text).error);
});

const READER_ENV = [
  'GHCP_MEM_AGENT_ID',
  'GHCP_MEM_REPO_SCOPE',
  'GHCP_MEM_POLICY_FILE',
  'GHCP_MEM_TASK_KEY',
  'GHCP_MEM_TASK_ALLOW_PLAINTEXT',
  'GHCP_MEM_TASK_ACTOR',
  'GHCP_MEM_TASK_WORKTREE',
  'GHCP_MEM_ALLOW_MCP_WRITE',
  'GHCP_MEM_READONLY',
  'GHCP_MEM_ALLOW_CROSS_REPO',
];

/** Launcher env with no inherited reader, policy, task or write configuration. */
function mcpEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GHCP_MEM_SEMANTIC: 'off' };
  for (const key of READER_ENV) delete env[key];
  // Fixtures in these tests carry no repository scope, so reads opt into cross-repository recall.
  return { ...env, GHCP_MEM_ALLOW_CROSS_REPO: 'true', ...overrides };
}

function runMcp(env: NodeJS.ProcessEnv, requests: object[]): Map<number, any> {
  const child = spawnSync(process.execPath, [join(__dirname, '..', 'mcpServer.js')], {
    input: requests.map((request) => JSON.stringify(request)).join('\n') + '\n',
    encoding: 'utf8',
    timeout: 20000,
    env,
  });
  assert.equal(child.status, 0, child.stderr);
  return new Map(
    child.stdout
      .trim()
      .split('\n')
      .map((line): [number, any] => {
        const reply = JSON.parse(line);
        return [reply.id, reply];
      }),
  );
}

test('MCP reads honor agent privacy and the organization read policy on tools and resources', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-read-policy-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, 'sessions.json');
  const policy = join(directory, 'policy.json');
  writeFileSync(
    store,
    JSON.stringify({
      version: 2,
      sessions: [
        {
          ...mkSession({ id: 'team-note', summary: 'zanzibar signing key rotation' }),
          scopeLevel: 'team',
          author: 'human:fixture',
        },
      ],
      lastUpdated: 0,
    }),
  );
  writeFileSync(
    policy,
    JSON.stringify({ version: 1, scopes: { team: { read: ['human'], write: 'all' } } }),
  );
  const search = {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'ghcpMem_search', arguments: { query: 'zanzibar' } },
  };
  const restricted = runMcp(
    mcpEnv({
      GHCP_MEM_STORE_PATH: store,
      GHCP_MEM_POLICY_FILE: policy,
      GHCP_MEM_AGENT_ID: 'agent:reviewer',
    }),
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ghcpMem_get', arguments: { id: 'team-note' } },
      },
      search,
      { jsonrpc: '2.0', id: 3, method: 'resources/read', params: { uri: 'memory://repo/recent' } },
    ],
  );
  for (const id of [1, 2, 3]) {
    assert.ok(
      !JSON.stringify(restricted.get(id)).includes('signing key rotation'),
      `reply ${id} exposed a memory the policy denies`,
    );
  }
  const permitted = runMcp(
    mcpEnv({
      GHCP_MEM_STORE_PATH: store,
      GHCP_MEM_POLICY_FILE: policy,
      GHCP_MEM_AGENT_ID: 'human:auditor',
    }),
    [search],
  );
  assert.ok(JSON.stringify(permitted.get(2)).includes('signing key rotation'));
});

test('MCP task context excludes memories private to another agent', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-task-scope-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const worktree = join(directory, 'worktree');
  mkdirSync(worktree);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: worktree });
  execFileSync(
    'git',
    [
      '-c',
      'user.name=ghcp-test',
      '-c',
      'user.email=ghcp-test@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '-q',
      '--allow-empty',
      '-m',
      'init',
    ],
    { cwd: worktree },
  );
  const store = join(directory, 'sessions.json');
  const scoped = { repoScope: 'fixture-repo', branchName: 'main', scopeLevel: 'agent' };
  writeFileSync(
    store,
    JSON.stringify({
      version: 2,
      sessions: [
        {
          ...mkSession({
            id: 'other-private',
            summary: 'agent-private handoff zanzibar rotation plan',
          }),
          ...scoped,
          author: 'agent:other',
        },
        {
          ...mkSession({
            id: 'own-note',
            summary: 'reviewer-owned handoff zanzibar rotation notes',
          }),
          ...scoped,
          author: 'agent:reviewer',
        },
      ],
      lastUpdated: 0,
    }),
  );
  const env = mcpEnv({
    GHCP_MEM_STORE_PATH: store,
    GHCP_MEM_AGENT_ID: 'agent:reviewer',
    GHCP_MEM_REPO_SCOPE: 'fixture-repo',
    GHCP_MEM_TASK_ACTOR: 'agent:reviewer',
    GHCP_MEM_TASK_WORKTREE: worktree,
    GHCP_MEM_TASK_PATH: join(directory, 'tasks'),
    GHCP_MEM_TASK_ALLOW_PLAINTEXT: 'true',
    GHCP_MEM_ALLOW_MCP_WRITE: 'true',
    GHCP_MEM_READONLY: 'false',
  });
  const started = runMcp(env, [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'ghcpMem_start_task',
        arguments: {
          requestId: 'scope-start-1',
          goal: 'zanzibar rotation',
          acceptanceCriteria: [{ id: 'rotation-1', text: 'rotation checked' }],
        },
      },
    },
  ]);
  const taskId = JSON.parse(started.get(1).result.content[0].text).id;
  assert.equal(typeof taskId, 'string');
  const compiled = runMcp(env, [
    {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'ghcpMem_compile_context', arguments: { taskId, maxTokens: 4096 } },
    },
  ]);
  const packet = compiled.get(2).result.content[0].text;
  assert.ok(packet.includes('reviewer-owned handoff'));
  assert.ok(!packet.includes('agent-private handoff'));
});

test('MCP derived lessons are withheld unless every supporting memory is visible to the reader', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-lesson-scope-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, 'sessions.json');
  const scoped = { repoScope: 'fixture-repo', branchName: 'main', scopeLevel: 'agent' };
  const lesson = (id: string, text: string, scope: string, sources: string[]) => ({
    id,
    kind: 'semantic',
    text,
    scope,
    tags: [],
    sources,
    supportCount: sources.length,
    confidence: 0.8,
    createdAt: 0,
    updatedAt: Date.now(),
  });
  writeFileSync(
    store,
    JSON.stringify({
      version: 2,
      sessions: [
        {
          ...mkSession({ id: 'private-note', summary: 'agent-private note' }),
          ...scoped,
          author: 'agent:other',
        },
        {
          ...mkSession({ id: 'own-note', summary: 'reviewer note' }),
          ...scoped,
          author: 'agent:reviewer',
        },
      ],
      lessons: [
        lesson('shared', 'shared lesson zanzibar rotation', 'fixture-repo', ['own-note']),
        lesson('restricted', 'restricted lesson zanzibar rotation', 'fixture-repo', [
          'own-note',
          'private-note',
        ]),
        lesson('other-repo', 'other repository lesson zanzibar rotation', 'other-repo', [
          'own-note',
        ]),
      ],
      lastUpdated: 0,
    }),
  );
  const replies = runMcp(
    mcpEnv({
      GHCP_MEM_STORE_PATH: store,
      GHCP_MEM_AGENT_ID: 'agent:reviewer',
      GHCP_MEM_REPO_SCOPE: 'fixture-repo',
    }),
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ghcpMem_lessons', arguments: {} },
      },
      { jsonrpc: '2.0', id: 2, method: 'resources/read', params: { uri: 'memory://repo/lessons' } },
    ],
  );
  for (const id of [1, 2]) {
    const text = JSON.stringify(replies.get(id));
    assert.ok(text.includes('shared lesson'), `reply ${id} withheld a visible lesson`);
    assert.ok(!text.includes('restricted lesson'), `reply ${id} exposed a restricted lesson`);
    assert.ok(
      !text.includes('other repository lesson'),
      `reply ${id} exposed another repository lesson`,
    );
  }
});

test('MCP supports bounded discovery, batched detail, and runtime schema rejection', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-budget-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'sessions.json');
  writeFileSync(
    file,
    JSON.stringify({
      version: 2,
      sessions: [
        mkSession({ id: 'one', summary: 'authentication' }),
        mkSession({ id: 'two', summary: 'authentication updates' }),
      ],
      lastUpdated: 0,
    }),
  );
  const calls = [
    {
      name: 'ghcpMem_search',
      arguments: { query: 'authentication', detail: 'index', maxTokens: 200 },
    },
    { name: 'ghcpMem_get', arguments: { ids: ['one', 'two'], maxTokens: 2400 } },
    { name: 'ghcpMem_get', arguments: { id: 7 } },
    { name: 'ghcpMem_store', arguments: {} },
  ];
  const input =
    calls
      .map((params, index) =>
        JSON.stringify({ jsonrpc: '2.0', id: index + 1, method: 'tools/call', params }),
      )
      .join('\n') + '\n';
  const child = spawnSync(process.execPath, [join(__dirname, '..', 'mcpServer.js')], {
    input,
    encoding: 'utf8',
    timeout: 10000,
    env: {
      ...process.env,
      GHCP_MEM_STORE_PATH: file,
      GHCP_MEM_READONLY: 'true',
      GHCP_MEM_ALLOW_CROSS_REPO: 'true',
    },
  });
  assert.equal(child.status, 0, child.stderr);
  const replies = child.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const discovery = JSON.parse(replies[0].result.content[0].text);
  assert.ok(Math.ceil(Buffer.byteLength(replies[0].result.content[0].text, 'utf8') / 4) <= 200);
  assert.match(discovery.receipt.sha256, /^[a-f0-9]{64}$/);
  assert.equal(JSON.parse(replies[1].result.content[0].text).count, 2);
  assert.ok(replies[2].error);
  assert.ok(replies[3].error);
});

test('MCP delete and lifecycle act only on sessions the caller can see and write', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-write-authz-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, 'sessions.json');
  const policy = join(directory, 'policy.json');
  writeFileSync(
    store,
    JSON.stringify({
      version: 2,
      sessions: [
        { ...mkSession({ id: 'other-private' }), scopeLevel: 'agent', author: 'agent:other' },
        { ...mkSession({ id: 'lead-team' }), scopeLevel: 'team', author: 'human:lead' },
        { ...mkSession({ id: 'own-private' }), scopeLevel: 'agent', author: 'agent:reviewer' },
      ],
      lastUpdated: 0,
    }),
  );
  writeFileSync(policy, JSON.stringify({ version: 1, scopes: { team: { write: ['human'] } } }));
  const replies = runMcp(
    mcpEnv({
      GHCP_MEM_STORE_PATH: store,
      GHCP_MEM_POLICY_FILE: policy,
      GHCP_MEM_AGENT_ID: 'agent:reviewer',
      GHCP_MEM_ALLOW_MCP_WRITE: 'true',
      GHCP_MEM_READONLY: 'false',
    }),
    [
      {
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ghcpMem_delete', arguments: { id: 'other-private' } },
      },
      {
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'ghcpMem_set_lifecycle',
          arguments: { id: 'other-private', lifecycle: 'merged' },
        },
      },
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'ghcpMem_delete', arguments: { id: 'lead-team' } },
      },
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'ghcpMem_delete', arguments: { id: 'own-private' } },
      },
    ],
  );
  // A hidden target reports exactly what an absent one does.
  assert.equal(JSON.parse(replies.get(1).result.content[0].text).deleted, 0);
  assert.match(replies.get(2).error.message, /No session matching id/);
  assert.match(replies.get(3).error.message, /denied the write/);
  // Positive control: the reader's own memory is still deletable.
  assert.equal(JSON.parse(replies.get(4).result.content[0].text).deleted, 1);
  const remaining = JSON.parse(readFileSync(store, 'utf8'))
    .sessions.map((session: { id: string }) => session.id)
    .sort();
  assert.deepEqual(remaining, ['lead-team', 'other-private']);
});

test('MCP reports the missing repository scope instead of reading across repositories', (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-no-scope-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, 'sessions.json');
  writeFileSync(
    store,
    JSON.stringify({
      version: 2,
      sessions: [mkSession({ id: 'elsewhere', summary: 'authentication rotation' })],
      lastUpdated: 0,
    }),
  );
  const child = spawnSync(process.execPath, [join(__dirname, '..', 'mcpServer.js')], {
    input:
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'ghcpMem_search', arguments: { query: 'authentication' } },
      }) + '\n',
    encoding: 'utf8',
    timeout: 10000,
    cwd: directory,
    env: mcpEnv({ GHCP_MEM_STORE_PATH: store, GHCP_MEM_ALLOW_CROSS_REPO: 'false' }),
  });
  assert.equal(child.status, 0, child.stderr);
  const body = JSON.parse(JSON.parse(child.stdout).result.content[0].text);
  assert.equal(body.results.length, 0);
  assert.match(body.scope_notice, /GHCP_MEM_ALLOW_CROSS_REPO/);
  assert.match(child.stderr, /No repository scope is configured/);
});

test('MCP search keeps the complete response within maxTokens, or refuses explicitly', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-search-budget-'));
  const store = join(directory, 'sessions.json');
  writeFileSync(
    store,
    JSON.stringify({
      version: 2,
      sessions: [mkSession({ id: 'rotation', summary: 'authentication rotation '.repeat(12) })],
      lastUpdated: 0,
    }),
  );
  const search = (maxTokens: number) => ({
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: {
      name: 'ghcpMem_search',
      arguments: { query: 'authentication', detail: 'index', maxTokens },
    },
  });
  const env = mcpEnv({ GHCP_MEM_STORE_PATH: store });
  for (const maxTokens of [128, 300]) {
    const text = runMcp(env, [search(maxTokens)]).get(1).result.content[0].text;
    assert.ok(
      Math.ceil(Buffer.byteLength(text, 'utf8') / 4) <= maxTokens,
      `maxTokens ${maxTokens}`,
    );
  }
  assert.match(runMcp(env, [search(1)]).get(1).error.message, /below the minimum response size/);
});

test('MCP search budget matrix: every relevance state fits 128, 256, 1200 and the maximum, or refuses explicitly', () => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-budget-matrix-'));
  const store = join(directory, 'sessions.json');
  writeFileSync(
    store,
    JSON.stringify({
      version: 2,
      sessions: [mkSession({ id: 'rotation', summary: 'authentication rotation '.repeat(40) })],
      lastUpdated: 0,
    }),
  );
  // Five significant terms, two matched: the best candidate clears ceil(n/3) yet stays below the 0.5 coverage floor.
  const states = [
    { name: 'match', query: 'authentication', expected: 'match' },
    { name: 'weak', query: 'authentication rotation zebra quokka llama', expected: 'weak_match' },
    { name: 'no-match', query: 'zebra quokka llama', expected: 'no_match' },
  ];
  const cases: Array<{ id: number; label: string; maxTokens: number; expected: string }> = [];
  const requests: object[] = [];
  for (const state of states) {
    for (const maxTokens of [128, 256, 1200, 32000]) {
      for (const detail of ['index', 'full']) {
        const id = requests.length + 1;
        cases.push({
          id,
          label: `${state.name}/${maxTokens}/${detail}`,
          maxTokens,
          expected: state.expected,
        });
        requests.push({
          jsonrpc: '2.0',
          id,
          method: 'tools/call',
          params: {
            name: 'ghcpMem_search',
            arguments: {
              query: state.query,
              maxTokens,
              ...(detail === 'index' ? { detail } : {}),
            },
          },
        });
      }
    }
  }
  const responses = runMcp(mcpEnv({ GHCP_MEM_STORE_PATH: store }), requests);
  for (const c of cases) {
    const response = responses.get(c.id);
    if (response.error) {
      assert.match(response.error.message, /below the minimum response size/, c.label);
      continue;
    }
    const text: string = response.result.content[0].text;
    assert.ok(Math.ceil(Buffer.byteLength(text, 'utf8') / 4) <= c.maxTokens, c.label);
    const body = JSON.parse(text);
    assert.equal(body.relevance_state, c.expected, c.label);
    if (c.expected !== 'no_match') {
      assert.ok(body.results.length > 0 || body.cannot_fit === true, c.label);
    }
  }
});

type SearchedMemory = {
  id: string;
  source: { verdict: string; historical: boolean; files: Array<Record<string, unknown>> };
};

test('MCP search reports whether a memory still matches its source in this repository', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-source-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const repo = join(directory, 'repo');
  mkdirSync(repo);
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
      { cwd: repo, stdio: 'ignore' },
    );
  git('init', '-q', '-b', 'main');
  git('remote', 'add', 'origin', 'https://github.com/acme/source-check.git');
  writeFileSync(join(repo, 'auth.ts'), 'export const rotate = 1;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'base');
  const scope = await deriveRepoScopeFromDirectory(repo);
  assert.ok(scope);
  const store = join(directory, 'sessions.json');
  writeFileSync(
    store,
    JSON.stringify({
      version: 2,
      sessions: [
        {
          ...mkSession({
            id: 'auth-session',
            summary: 'authentication rotation policy',
            keyFiles: ['auth.ts'],
          }),
          repoScope: scope.id,
          keyFileHashes: { 'auth.ts': semanticTextSignature('export const rotate = 1;\n') },
        },
      ],
      lastUpdated: 0,
    }),
  );
  // The launcher's working directory is the repository, as it is for real MCP clients.
  const search = (): SearchedMemory => {
    const child = spawnSync(process.execPath, [join(__dirname, '..', 'mcpServer.js')], {
      cwd: repo,
      env: mcpEnv({
        GHCP_MEM_STORE_PATH: store,
        GHCP_MEM_ALLOW_CROSS_REPO: 'false',
        GHCP_MEM_REPO_SCOPE: '',
      }),
      input:
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'ghcpMem_search', arguments: { query: 'authentication' } },
        }) + '\n',
      encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const body = JSON.parse(JSON.parse(child.stdout.trim()).result.content[0].text) as {
      results: SearchedMemory[];
    };
    return body.results[0];
  };

  const first = search();
  assert.equal(first.id, 'auth-session');
  assert.equal(first.source.verdict, 'current');
  assert.equal(first.source.historical, false);

  writeFileSync(join(repo, 'auth.ts'), 'export const rotate = 2;\n');
  const second = search();
  assert.equal(second.id, 'auth-session', 'a changed memory stays available as rationale');
  assert.equal(second.source.verdict, 'changed');
  assert.equal(second.source.historical, true);
  assert.deepEqual(second.source.files, [{ path: 'auth.ts', state: 'drifted', dirty: true }]);
});

test('MCP search budgets hold on the lexical-fallback path, where the semantic provider failed to load', async () => {
  _setNeuralStateForTest({ kind: 'fallback', reason: 'semantic provider failed to load: fixture' });
  try {
    const db = {
      version: 2,
      lastUpdated: 0,
      sessions: [mkSession({ id: 'rotation', summary: 'authentication rotation '.repeat(12) })],
    };
    const context: ReadContext = { mode: 'cross-repo', policy: defaultPolicy() };
    const queries = [
      'authentication',
      'authentication rotation zebra quokka llama',
      'zebra quokka llama',
    ];
    for (const query of queries) {
      for (const maxTokens of [128, 256, 1200, 32000]) {
        for (const detail of ['index', 'full']) {
          const label = `${query}/${maxTokens}/${detail}`;
          let text: string;
          try {
            text = (
              await runCall('ghcpMem_search', { query, maxTokens, detail }, db as any, context)
            ).content[0].text;
          } catch (error) {
            assert.match((error as Error).message, /below the minimum response size/, label);
            continue;
          }
          assert.ok(Math.ceil(Buffer.byteLength(text, 'utf8') / 4) <= maxTokens, label);
          const body = JSON.parse(text);
          assert.equal(body.retrieval_mode, 'lexical-fallback', label);
          assert.match(body.fallback_reason, /fixture/, label);
        }
      }
    }
  } finally {
    _setNeuralStateForTest({ kind: 'off' });
  }
});

test('MCP recent, timeline and compile attach source verdicts to the memories they return', async () => {
  const now = Date.now();
  const db = {
    version: 2,
    lastUpdated: 0,
    sessions: [
      mkSession({
        id: 'rotation',
        summary: 'authentication rotation '.repeat(8),
        keyFiles: ['auth.ts'],
        startTime: now - 2_000,
        endTime: now - 1_000,
      }),
    ],
  };
  const context: ReadContext = { mode: 'cross-repo', policy: defaultPolicy() };
  const recent = JSON.parse(
    (await runCall('ghcpMem_recent', {}, db as any, context)).content[0].text,
  );
  const timeline = JSON.parse(
    (await runCall('ghcpMem_timeline', { days: 30 }, db as any, context)).content[0].text,
  );
  assert.equal(recent.results[0].source.verdict, 'unverified');
  assert.equal(timeline.results[0].source.verdict, 'unverified');

  let sawSession = false;
  for (const maxTokens of [128, 256, 1200, 32000]) {
    const label = `compile maxTokens ${maxTokens}`;
    let text: string;
    try {
      text = (
        await runCall(
          'ghcpMem_compile',
          { query: 'authentication rotation', maxTokens },
          db as any,
          context,
        )
      ).content[0].text;
    } catch (error) {
      assert.match((error as Error).message, /cannot fit/, label);
      continue;
    }
    assert.ok(estimatedContextTokens(text) <= maxTokens, label);
    for (const item of JSON.parse(text).plan.filter((entry: any) => entry.kind === 'session')) {
      sawSession = true;
      assert.equal(item.source?.verdict, 'unverified', label);
    }
  }
  assert.ok(sawSession, 'the largest budget must include the matching session with its verdict');
});

test('MCP get batches fit each supported maxTokens budget and keep their source verdicts', async () => {
  const db = {
    version: 2,
    lastUpdated: 0,
    sessions: [
      mkSession({ id: 'alpha', summary: 'authentication rotation '.repeat(10) }),
      mkSession({ id: 'beta', summary: 'authentication updates '.repeat(10) }),
    ],
  };
  const context: ReadContext = { mode: 'cross-repo', policy: defaultPolicy() };
  let sawCannotFit = false;
  for (const maxTokens of [128, 256, 1200, 32000]) {
    const label = `get maxTokens ${maxTokens}`;
    let text: string;
    try {
      text = (
        await runCall('ghcpMem_get', { ids: ['alpha', 'beta'], maxTokens }, db as any, context)
      ).content[0].text;
    } catch (error) {
      assert.match((error as Error).message, /below the minimum response size/, label);
      continue;
    }
    assert.ok(estimatedContextTokens(text) <= maxTokens, label);
    const body = JSON.parse(text);
    if (body.count === 0) {
      assert.equal(body.cannot_fit, true, label);
      sawCannotFit = true;
    }
    for (const result of body.results) {
      assert.equal(result.source.verdict, 'unverified', label);
    }
  }
  assert.ok(sawCannotFit, 'the smallest budget must withhold both memories and say so');
});

function runMcpAsync(env: NodeJS.ProcessEnv, requests: object[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [join(__dirname, '..', 'mcpServer.js')], { env });
    let stderr = '';
    child.stdout.resume();
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) =>
      code === 0 ? resolve() : reject(new Error(`exit ${code}: ${stderr}`)),
    );
    child.stdin.end(requests.map((request) => JSON.stringify(request)).join('\n') + '\n');
  });
}

test('MCP writes from concurrent processes are serialized, not overwritten', async (context) => {
  const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-concurrent-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = join(directory, 'sessions.json');
  writeFileSync(store, JSON.stringify({ version: 2, sessions: [], lastUpdated: 0 }));
  const env = mcpEnv({
    GHCP_MEM_STORE_PATH: store,
    GHCP_MEM_ALLOW_MCP_WRITE: 'true',
    GHCP_MEM_READONLY: 'false',
  });
  const writers = [0, 1, 2, 3].map((writer) =>
    runMcpAsync(
      env,
      [0, 1, 2, 3, 4].map((n) => ({
        jsonrpc: '2.0',
        id: n + 1,
        method: 'tools/call',
        params: {
          name: 'ghcpMem_store',
          arguments: { summary: `writer ${writer} memory ${n}` },
        },
      })),
    ),
  );
  await Promise.all(writers);
  const saved: { summary: string }[] = JSON.parse(readFileSync(store, 'utf8')).sessions;
  assert.equal(saved.length, 20);
  assert.equal(new Set(saved.map((session) => session.summary)).size, 20);
});
