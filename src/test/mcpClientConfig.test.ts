import { test } from 'node:test';
import assert from 'node:assert/strict';
import { externalMcpClientConfig } from '../mcpClientConfig';

test('external MCP config: a Windows server path with spaces and backslashes stays one argument', () => {
  const script = 'C:\\Users\\Jane Doe\\.vscode\\extensions\\itcredibl.ghcp-mem\\out\\mcpServer.js';
  const entry = JSON.parse(externalMcpClientConfig(script)).mcpServers['ghcp-mem'];
  assert.equal(entry.command, 'node');
  assert.deepEqual(entry.args, [script]);
});
