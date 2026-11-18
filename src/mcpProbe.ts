/**
 * Launch and discovery check for the stdio MCP server. It starts the server the way an
 * external client does, runs initialize and tools/list, then stops it. It never reads or
 * writes the memory store. Node-only, so diagnostics and tests share one implementation.
 */
import { spawn } from 'node:child_process';

export interface McpProbeResult {
  ok: boolean;
  serverVersion?: string;
  protocolVersion?: string;
  toolCount?: number;
  error?: string;
}

export interface McpProbeOptions {
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const PROBE_PROTOCOL_VERSION = '2025-06-18';

interface Reply {
  id?: number;
  result?: {
    protocolVersion?: unknown;
    serverInfo?: { version?: unknown };
    tools?: unknown;
  };
  error?: { message?: unknown };
}

function parseReply(line: string): Reply | undefined {
  if (!line.trim()) return undefined;
  try {
    const value: unknown = JSON.parse(line);
    return typeof value === 'object' && value !== null ? (value as Reply) : undefined;
  } catch {
    return undefined;
  }
}

export function probeMcpServer(options: McpProbeOptions): Promise<McpProbeResult> {
  return new Promise((resolve) => {
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const child = spawn(options.command, [...options.args], {
      env: options.env,
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      signal: AbortSignal.timeout(timeoutMs),
    });
    let settled = false;
    let buffer = '';
    let serverVersion: string | undefined;
    let protocolVersion: string | undefined;

    const finish = (result: McpProbeResult): void => {
      if (settled) return;
      settled = true;
      child.kill();
      resolve(result);
    };
    const send = (message: object): void => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };

    // A server that exits early surfaces through the exit event; a write to its closed stdin must not crash the host.
    child.stdin.on('error', () => undefined);
    child.on('error', (error) =>
      finish({
        ok: false,
        error: error.name === 'AbortError' ? `no reply within ${timeoutMs} ms` : error.message,
      }),
    );
    child.on('exit', (code) =>
      finish({ ok: false, error: `server exited with code ${code} before answering` }),
    );
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk;
      for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
        const reply = parseReply(buffer.slice(0, end));
        buffer = buffer.slice(end + 1);
        if (reply === undefined) continue;
        if (reply.error) {
          finish({
            ok: false,
            error: `server returned an error: ${String(reply.error.message ?? 'unknown')}`,
          });
          return;
        }
        if (reply.id === 1) {
          const info = reply.result?.serverInfo?.version;
          const protocol = reply.result?.protocolVersion;
          serverVersion = typeof info === 'string' ? info : undefined;
          protocolVersion = typeof protocol === 'string' ? protocol : undefined;
          send({ jsonrpc: '2.0', method: 'notifications/initialized' });
          send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
        } else if (reply.id === 2) {
          const tools = reply.result?.tools;
          finish({
            ok: true,
            serverVersion,
            protocolVersion,
            toolCount: Array.isArray(tools) ? tools.length : 0,
          });
          return;
        }
      }
    });

    send({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: PROBE_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'ghcp-mem-launch-check', version: '1' },
      },
    });
  });
}
