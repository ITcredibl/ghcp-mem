import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKey, serializeDb, deserializeDb, isEncryptedEnvelope } from '../storageCrypto';
import { searchSessions, timelineSessions, TOOLS, redactPersistedStrings } from '../mcpServer';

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
        GHCP_MEM_ALLOW_MCP_WRITE: 'true',
        GHCP_MEM_READONLY: 'false',
      },
    });
    assert.equal(child.status, 0, child.stderr);
    assert.ok(JSON.parse(child.stdout).error);
    assert.equal(readFileSync(file, 'utf8'), original);
  }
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
];

/** Launcher env with no inherited reader, policy, task or write configuration. */
function mcpEnv(overrides: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GHCP_MEM_SEMANTIC: 'off' };
  for (const key of READER_ENV) delete env[key];
  return { ...env, ...overrides };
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
    env: { ...process.env, GHCP_MEM_STORE_PATH: file, GHCP_MEM_READONLY: 'true' },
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
