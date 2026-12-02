import * as assert from 'assert';
import * as vscode from 'vscode';
import type { Harness } from './runner';
import type { GhcpMemDiagnostics } from '../../extension';
import {
  pollUntil,
  readMirrorRaw,
  readMirrorSessions,
  sleep,
  typeIntoWorkspaceFile,
  waitForActivation,
} from './helpers';

export function registerInstalledWriteSuite(t: Harness): void {
  t.test('installed VSIX activates and persists a captured session', async () => {
    const ext = await waitForActivation();
    for (let i = 0; i < 3; i++) {
      await typeIntoWorkspaceFile(
        `installed${i}.ts`,
        `\nexport function installedSmoke${i}(): number { return ${i}; }\n`,
      );
    }
    await vscode.commands.executeCommand('ghcpMem.captureSnapshot');
    const api = ext.exports as GhcpMemDiagnostics | undefined;
    assert.ok(api, 'installed extension did not expose diagnostics');
    for (let attempt = 0; attempt < 60; attempt++) {
      const persisted = await api.verifyPersistedStore();
      const mirrored = readMirrorSessions() ?? [];
      if (
        (persisted.persistedSessionCount ?? 0) > 0 &&
        mirrored.some((session) => session.keyFiles?.some((file) => file.includes('installed0.ts')))
      ) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.fail('installed extension did not persist a session to globalState and the disk mirror');
  });
}

export function registerInstalledRestartSuite(t: Harness): void {
  t.test('installed VSIX restores persisted memory after a host restart', async () => {
    const ext = await waitForActivation();
    const api = ext.exports as GhcpMemDiagnostics | undefined;
    assert.ok(api, 'installed extension did not expose diagnostics after restart');
    const probeRetrieval = api.probeRetrieval?.bind(api);
    assert.ok(probeRetrieval, 'retrieval probe absent: GHCP_MEM_ITEST_PHASE not set in this host?');
    let restored = false;
    for (let attempt = 0; attempt < 60; attempt++) {
      const probe = probeRetrieval('installed0', 'installed0.ts');
      if (probe.recentCount > 0 && probe.entitySessionCount > 0) {
        restored = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(restored, 'extension did not restore the installed-session memory after restart');
    const mirrored = readMirrorSessions() ?? [];
    assert.ok(
      mirrored.some((session) => session.keyFiles?.some((file) => file.includes('installed0.ts'))),
      'disk mirror did not survive restart',
    );
  });
}

export function registerInstalledEncryptedSuite(t: Harness): void {
  t.test('installed VSIX persists encrypted sessions when os-keychain is enabled', async () => {
    const ext = await waitForActivation();
    for (let i = 0; i < 3; i++) {
      await typeIntoWorkspaceFile(
        `installed-enc${i}.ts`,
        `\nexport function installedEnc${i}(): number { return ${i}; }\n`,
      );
    }
    await vscode.commands.executeCommand('ghcpMem.captureSnapshot');
    await pollUntil(
      () => readMirrorRaw(),
      30_000,
      'encrypted ~/.ghcp-mem/sessions.json mirror from installed VSIX',
    );
    await sleep(1_500);
    const raw = readMirrorRaw();
    assert.ok(raw && raw.startsWith('{"kind":"ghcp-mem-encrypted"'), 'mirror is not encrypted');
    assert.ok(!raw.includes('installed-enc0.ts'), 'plaintext leaked into encrypted mirror');
    const api = ext.exports as GhcpMemDiagnostics | undefined;
    assert.ok(api, 'installed extension did not expose diagnostics');
    const persisted = await api.verifyPersistedStore();
    assert.strictEqual(persisted.encrypted, true);
    assert.strictEqual(persisted.mode, 'os-keychain');
    assert.ok((persisted.persistedSessionCount ?? 0) > 0);
  });
}
