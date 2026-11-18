import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildDiagnostics, DiagnosticCheck, DiagnosticInputs } from '../diagnostics';

const healthy: DiagnosticInputs = {
  capture: { terminal: 'metadata-only', codeSnippets: true },
  persistence: {
    sessions: 3,
    lockedOut: false,
    encryption: 'off',
    sharedFile: 'readable',
    backups: 0,
  },
  retrieval: { mcpProviderAvailable: true, semantic: 'not-installed' },
  scope: { id: 'abc123', label: 'repo', fromGitRemote: true, crossRepoRecall: false },
  policy: { state: 'absent' },
  egress: { enterpriseMode: false, allowed: true },
};

const ready: DiagnosticInputs = {
  ...healthy,
  mcp: { ok: true, serverVersion: '1.24.0', protocolVersion: '2026-07-28', toolCount: 27 },
  persistence: { ...healthy.persistence, lastPersistedAt: Date.UTC(2026, 10, 16, 12) },
};

test('diagnostics: a failed MCP launch check is an error, and a passed one names the server', () => {
  const failed = buildDiagnostics({
    ...ready,
    mcp: { ok: false, error: 'server exited with code 1' },
  });
  assert.equal(failed.find((c) => c.message.includes('launch check'))?.status, 'error');
  const passed = buildDiagnostics(ready).find((c) => c.message.includes('lists 27 tools'));
  assert.match(passed?.message ?? '', /server 1\.24\.0, protocol 2026-07-28/);
});

test('diagnostics: OpenTelemetry blocked by enterprise mode is information, an approved export is a warning', () => {
  const telemetry = (active: boolean): DiagnosticCheck[] =>
    buildDiagnostics({
      ...ready,
      egress: { enterpriseMode: true, allowed: false, telemetry: { requested: true, active } },
    });
  assert.equal(telemetry(false).find((c) => c.message.includes('OpenTelemetry'))?.status, 'info');
  assert.equal(telemetry(true).find((c) => c.message.includes('OpenTelemetry'))?.status, 'warn');
});

test('diagnostics: the last change written to the shared store is shown with its time', () => {
  const written = buildDiagnostics(ready).find((c) => c.message.startsWith('Last change written'));
  assert.equal(
    written?.message,
    'Last change written to the shared store: 2026-11-16T12:00:00.000Z.',
  );
});

function problems(checks: DiagnosticCheck[]): DiagnosticCheck[] {
  return checks.filter((check) => check.status === 'warn' || check.status === 'error');
}

test('diagnostics: a healthy setup reports no warnings or errors', () => {
  assert.deepEqual(problems(buildDiagnostics(healthy)), []);
});

test('diagnostics: a locked store is a persistence error, distinct from missing capture', () => {
  const checks = buildDiagnostics({
    ...healthy,
    persistence: { ...healthy.persistence, lockedOut: true },
  });
  assert.ok(checks.some((c) => c.layer === 'persistence' && c.status === 'error'));
  assert.ok(checks.every((c) => c.layer !== 'capture' || c.status !== 'error'));
});

test('diagnostics: an unreadable shared file is flagged before a write replaces it', () => {
  const checks = buildDiagnostics({
    ...healthy,
    persistence: { ...healthy.persistence, sharedFile: 'unreadable' },
  });
  assert.ok(
    checks.some(
      (c) =>
        c.layer === 'persistence' &&
        c.status === 'warn' &&
        /kept in the backups folder/.test(c.message),
    ),
  );
});

test('diagnostics: an unresolved repository scope is a scope warning, not a silent empty result', () => {
  const checks = buildDiagnostics({ ...healthy, scope: { ...healthy.scope, id: undefined } });
  assert.ok(checks.some((c) => c.layer === 'scope' && c.status === 'warn'));
});

test('diagnostics: cross-repository recall is reported as a scope warning', () => {
  const checks = buildDiagnostics({
    ...healthy,
    scope: { ...healthy.scope, crossRepoRecall: true },
  });
  assert.ok(checks.some((c) => c.layer === 'scope' && c.status === 'warn'));
});

test('diagnostics: an invalid committed policy is reported as failing closed', () => {
  const checks = buildDiagnostics({ ...healthy, policy: { state: 'invalid' } });
  assert.ok(
    checks.some(
      (c) => c.layer === 'policy' && c.status === 'error' && /fail closed/.test(c.message),
    ),
  );
});

test('diagnostics: enterprise mode without approval reports that captured text stays local', () => {
  const checks = buildDiagnostics({
    ...healthy,
    egress: { enterpriseMode: true, allowed: false },
  });
  assert.ok(
    checks.some((c) => c.layer === 'egress' && c.status === 'ok' && /stays local/.test(c.message)),
  );
});
