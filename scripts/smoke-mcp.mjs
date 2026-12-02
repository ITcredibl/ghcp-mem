#!/usr/bin/env node
/* eslint-disable no-console */

import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const server = resolve(process.argv[2] ?? '');
if (!process.argv[2]) throw new Error('Usage: node scripts/smoke-mcp.mjs <installed-mcpServer.js>');

const directory = mkdtempSync(join(tmpdir(), 'ghcp-mem-mcp-smoke-'));
const plainStore = join(directory, 'plain-sessions.json');
const encryptedStore = join(directory, 'encrypted-sessions.json');
const key = randomBytes(32).toString('hex');
const wrongKey = randomBytes(32).toString('hex');
const secret = 'sk-proj-ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const validAgentId = 'copilot:package-smoke';

function request(id, method, params) {
  return { jsonrpc: '2.0', id, method, ...(params ? { params } : {}) };
}

function runServer(storePath, requests, encryptionKey = '') {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [server], {
      env: {
        ...process.env,
        GHCP_MEM_AGENT_ID: validAgentId,
        GHCP_MEM_ALLOW_MCP_WRITE: 'true',
        GHCP_MEM_READONLY: 'false',
        GHCP_MEM_STORE_PATH: storePath,
        GHCP_MEM_KEY: encryptionKey,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdout = [];
    const stderr = [];
    let settled = false;
    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error('installed MCP server did not exit within 15 seconds'));
    }, 15_000);

    child.stdout.setEncoding('utf8').on('data', (chunk) => stdout.push(chunk));
    child.stderr.setEncoding('utf8').on('data', (chunk) => stderr.push(chunk));
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      reject(error);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (code !== 0) {
        reject(new Error(`installed MCP server exited with ${code}: ${stderr.join('')}`));
        return;
      }
      try {
        resolvePromise(
          stdout
            .join('')
            .split(/\r?\n/)
            .filter(Boolean)
            .map((line) => JSON.parse(line)),
        );
      } catch (error) {
        reject(new Error(`installed MCP server returned invalid JSON-RPC: ${String(error)}`));
      }
    });

    for (const message of requests) child.stdin.write(`${JSON.stringify(message)}\n`);
    child.stdin.end();
  });
}

function responseFor(responses, id) {
  const response = responses.find((entry) => entry.id === id);
  if (!response) throw new Error(`installed MCP server omitted response ${id}`);
  if (response.error) throw new Error(`MCP request ${id} failed: ${response.error.message}`);
  return response;
}

try {
  const plainResponses = await runServer(plainStore, [
    request(1, 'initialize', { protocolVersion: '2025-03-26' }),
    request(2, 'tools/list'),
    request(3, 'tools/call', {
      name: 'ghcpMem_store',
      arguments: {
        summary: `Installed VSIX smoke. This credential must be redacted: ${secret}`,
        keyTopics: ['package-smoke', 'mcp'],
      },
    }),
  ]);
  const initialized = responseFor(plainResponses, 1).result;
  if (initialized.serverInfo.name !== 'ghcp-mem') {
    throw new Error(`unexpected MCP server name: ${initialized.serverInfo.name}`);
  }
  const tools = responseFor(plainResponses, 2).result.tools;
  if (tools.length !== 27 || !tools.some((tool) => tool.name === 'ghcpMem_store')) {
    throw new Error(`unexpected MCP tool catalog (${tools.length} tools)`);
  }
  const stored = JSON.parse(responseFor(plainResponses, 3).result.content[0].text);
  if (!stored.stored) throw new Error('MCP store tool did not persist the smoke memory');
  const plainRaw = readFileSync(plainStore, 'utf8');
  if (plainRaw.includes(secret) || !plainRaw.includes('[REDACTED:openai-key]')) {
    throw new Error('installed MCP server failed to redact the OpenAI key before persistence');
  }

  const encryptedResponses = await runServer(
    encryptedStore,
    [
      request(4, 'initialize', { protocolVersion: '2025-03-26' }),
      request(5, 'tools/call', {
        name: 'ghcpMem_store',
        arguments: { summary: 'Installed VSIX encrypted persistence smoke.' },
      }),
    ],
    key,
  );
  if (!JSON.parse(responseFor(encryptedResponses, 5).result.content[0].text).stored) {
    throw new Error('installed MCP server did not persist encrypted smoke memory');
  }
  const encryptedRaw = readFileSync(encryptedStore, 'utf8');
  if (
    !encryptedRaw.startsWith('{"kind":"ghcp-mem-encrypted"') ||
    encryptedRaw.includes('Installed VSIX encrypted persistence smoke.')
  ) {
    throw new Error('installed MCP server did not encrypt the new store at rest');
  }

  const wrongKeyResponses = await runServer(
    encryptedStore,
    [
      request(6, 'tools/call', {
        name: 'ghcpMem_search',
        arguments: { query: 'Installed VSIX encrypted persistence' },
      }),
      request(7, 'tools/call', {
        name: 'ghcpMem_store',
        arguments: { summary: 'This wrong-key write must be suspended.' },
      }),
    ],
    wrongKey,
  );
  const search = JSON.parse(responseFor(wrongKeyResponses, 6).result.content[0].text);
  if (search.count !== 0) throw new Error('wrong-key MCP search did not fail closed');
  const writeError = wrongKeyResponses.find((entry) => entry.id === 7)?.error?.message ?? '';
  if (!/writes are suspended/i.test(writeError)) {
    throw new Error(`wrong-key MCP write was not suspended: ${writeError || 'no error returned'}`);
  }

  console.log(
    '[mcp-smoke] installed MCP protocol, 27-tool catalog, redaction, encryption, and wrong-key safeguards passed',
  );
} finally {
  rmSync(directory, { recursive: true, force: true });
}
