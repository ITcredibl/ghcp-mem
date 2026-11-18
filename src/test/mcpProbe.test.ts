import { test } from 'node:test';
import assert from 'node:assert/strict';
import { probeMcpServer } from '../mcpProbe';

test('the launch check reports a server that exits before answering', async () => {
  const result = await probeMcpServer({
    command: process.execPath,
    args: ['-e', 'process.exit(3)'],
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /exited with code 3/);
});

test('the launch check gives up on a server that never answers', async () => {
  const result = await probeMcpServer({
    command: process.execPath,
    args: ['-e', 'setInterval(() => {}, 1000)'],
    timeoutMs: 300,
  });
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /no reply within 300 ms/);
});

test('the launch check reports a missing executable as a result, not an exception', async () => {
  const result = await probeMcpServer({ command: 'ghcp-mem-no-such-binary', args: [] });
  assert.equal(result.ok, false);
  assert.ok(result.error);
});
