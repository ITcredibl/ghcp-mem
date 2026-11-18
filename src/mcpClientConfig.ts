/**
 * The MCP client entry GHCP-MEM documents for external clients (Cursor, Cline,
 * Windsurf, Claude Desktop). Pure module. The arguments travel as a JSON array, so a
 * server path with spaces or backslashes needs no shell quoting.
 */
export function externalMcpClientConfig(
  serverScript: string,
  options: { command?: string; typed?: boolean } = {},
): string {
  const entry = {
    ...(options.typed ? { type: 'stdio' } : {}),
    command: options.command ?? 'node',
    args: [serverScript],
  };
  return JSON.stringify({ mcpServers: { 'ghcp-mem': entry } }, null, 2);
}
