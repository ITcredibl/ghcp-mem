/**
 * Diagnostics report. Pure module (no vscode import).
 *
 * "My memory is missing" can fail in several layers: nothing was captured, the store
 * cannot be written, no client can reach it, the repository scope hides it, or policy
 * withholds it. Each check names the layer it covers, so the report points at one.
 */
import type { McpProbeResult } from './mcpProbe';

export type DiagnosticStatus = 'ok' | 'info' | 'warn' | 'error';
export type DiagnosticLayer =
  | 'capture'
  | 'persistence'
  | 'retrieval'
  | 'scope'
  | 'policy'
  | 'egress';

export interface DiagnosticCheck {
  layer: DiagnosticLayer;
  status: DiagnosticStatus;
  message: string;
}

export interface DiagnosticInputs {
  capture: { terminal: 'off' | 'metadata-only' | 'full'; codeSnippets: boolean };
  persistence: {
    sessions: number;
    lockedOut: boolean;
    encryption: 'off' | 'os-keychain' | 'passphrase';
    sharedFile: 'missing' | 'readable' | 'unreadable';
    backups: number;
    /** Time of the last change recorded in the shared store, when that file is readable. */
    lastPersistedAt?: number;
  };
  retrieval: {
    mcpProviderAvailable: boolean;
    semantic: 'active' | 'disabled' | 'installed-not-loaded' | 'not-installed';
  };
  scope: { id?: string; label?: string; fromGitRemote: boolean; crossRepoRecall: boolean };
  policy: { state: 'absent' | 'valid' | 'invalid' };
  egress: {
    enterpriseMode: boolean;
    allowed: boolean;
    /** OpenTelemetry export: requested in settings, and active after the enterprise gate. */
    telemetry?: { requested: boolean; active: boolean };
  };
  /** Result of the MCP launch and discovery check, when it was run. */
  mcp?: McpProbeResult;
}

function mcpLaunchCheck(probe: McpProbeResult | undefined): DiagnosticCheck {
  if (probe === undefined) {
    return { layer: 'retrieval', status: 'info', message: 'The MCP launch check was not run.' };
  }
  if (!probe.ok) {
    return {
      layer: 'retrieval',
      status: 'error',
      message: `The MCP server did not pass a launch check: ${probe.error ?? 'unknown error'}. External agents cannot reach memory until this is fixed.`,
    };
  }
  return {
    layer: 'retrieval',
    status: 'ok',
    message: `The MCP server starts, answers initialize and lists ${probe.toolCount ?? 0} tools (server ${probe.serverVersion ?? 'unknown'}, protocol ${probe.protocolVersion ?? 'unknown'}).`,
  };
}

export function buildDiagnostics(input: DiagnosticInputs): DiagnosticCheck[] {
  const checks: DiagnosticCheck[] = [];
  const { capture, persistence, retrieval, scope, policy, egress } = input;

  checks.push(
    capture.terminal === 'off'
      ? { layer: 'capture', status: 'info', message: 'Terminal commands are not captured.' }
      : { layer: 'capture', status: 'ok', message: `Terminal capture: ${capture.terminal}.` },
  );

  if (persistence.lockedOut) {
    checks.push({
      layer: 'persistence',
      status: 'error',
      message:
        'The store is encrypted and its key is unavailable. Capture and writes are suspended until the key is supplied.',
    });
  } else {
    checks.push({
      layer: 'persistence',
      status: 'ok',
      message: `${persistence.sessions} memories on this machine (encryption: ${persistence.encryption}).`,
    });
  }
  if (persistence.sharedFile === 'unreadable') {
    checks.push({
      layer: 'persistence',
      status: 'warn',
      message:
        'The shared store file cannot be read with this key. It is kept in the backups folder before the next write replaces it.',
    });
  } else if (persistence.sharedFile === 'missing') {
    checks.push({
      layer: 'persistence',
      status: 'info',
      message: 'The shared store file does not exist yet. It is created on the first write.',
    });
  } else {
    checks.push({
      layer: 'persistence',
      status: 'ok',
      message: 'The shared store file is readable, so MCP clients see the same memories.',
    });
  }
  if (persistence.lastPersistedAt !== undefined) {
    checks.push({
      layer: 'persistence',
      status: 'ok',
      message: `Last change written to the shared store: ${new Date(persistence.lastPersistedAt).toISOString()}.`,
    });
  }
  if (persistence.backups > 0) {
    checks.push({
      layer: 'persistence',
      status: 'info',
      message: `${persistence.backups} preserved copies are in the backups folder.`,
    });
  }

  checks.push(
    retrieval.mcpProviderAvailable
      ? {
          layer: 'retrieval',
          status: 'ok',
          message:
            'The VS Code MCP server provider is available, so agents are offered the GHCP-MEM server.',
        }
      : {
          layer: 'retrieval',
          status: 'warn',
          message:
            'This VS Code build has no MCP server provider. Configure external clients with "Show External MCP Client Config".',
        },
  );
  checks.push(mcpLaunchCheck(input.mcp));
  const semantic = {
    active: { status: 'ok' as const, message: 'Semantic retrieval is active.' },
    disabled: {
      status: 'info' as const,
      message: 'Semantic retrieval is disabled by the environment.',
    },
    'installed-not-loaded': {
      status: 'warn' as const,
      message: 'Semantic assets are installed but did not load. See the GHCP-MEM log.',
    },
    'not-installed': {
      status: 'info' as const,
      message: 'Semantic retrieval is not installed. Keyword and lexical retrieval still work.',
    },
  }[retrieval.semantic];
  checks.push({ layer: 'retrieval', ...semantic });

  if (!scope.id) {
    checks.push({
      layer: 'scope',
      status: 'warn',
      message:
        'No repository scope is resolved. MCP reads return nothing until GHCP_MEM_REPO_SCOPE is set or the server starts inside a repository.',
    });
  } else if (scope.crossRepoRecall) {
    checks.push({
      layer: 'scope',
      status: 'warn',
      message: 'Cross-repository recall is on: MCP reads every repository in the store.',
    });
  } else {
    checks.push({
      layer: 'scope',
      status: 'ok',
      message: `MCP reads are limited to ${scope.label ?? 'this repository'}${scope.fromGitRemote ? '' : ' (workspace folder, no git remote)'}.`,
    });
  }

  checks.push(
    policy.state === 'absent'
      ? {
          layer: 'policy',
          status: 'info',
          message: 'No committed memory policy. Reads and writes are not restricted by policy.',
        }
      : policy.state === 'valid'
        ? { layer: 'policy', status: 'ok', message: 'The committed memory policy applies.' }
        : {
            layer: 'policy',
            status: 'error',
            message:
              'The committed memory policy is invalid. Reads and writes fail closed until it is fixed or removed.',
          },
  );

  if (!egress.enterpriseMode) {
    checks.push({
      layer: 'egress',
      status: 'info',
      message:
        'Model compression and model embeddings send captured text to a language model (default).',
    });
  } else if (egress.allowed) {
    checks.push({
      layer: 'egress',
      status: 'warn',
      message:
        'Enterprise mode with model egress approved: captured text may reach a language model.',
    });
  } else {
    checks.push({
      layer: 'egress',
      status: 'ok',
      message:
        'Enterprise mode: captured text stays local (no model compression or model embeddings).',
    });
  }

  if (egress.telemetry?.requested) {
    checks.push(
      egress.telemetry.active
        ? {
            layer: 'egress',
            status: 'warn',
            message:
              'OpenTelemetry export is on: token counts and operation names go to the configured collector.',
          }
        : {
            layer: 'egress',
            status: 'info',
            message:
              'OpenTelemetry export is off because enterprise mode blocks it. Set ghcpMem.allowTelemetryExport to approve it.',
          },
    );
  }

  return checks;
}

export function formatDiagnostics(checks: readonly DiagnosticCheck[]): string[] {
  return checks.map((check) => `[${check.status.toUpperCase()}] ${check.layer}: ${check.message}`);
}
