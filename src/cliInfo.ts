/**
 * Shared --version/--help handling for the stand-alone CLI bundles
 * (ghcp-mem-agent, ghcp-mem-ci-seed). Pure module: no vscode import, so it
 * is safe inside every production bundle (see productionBundle.test.ts).
 */

declare const __GHCP_MEM_VERSION__: string | undefined;

export function cliVersion(): string {
  if (typeof __GHCP_MEM_VERSION__ === 'string') return __GHCP_MEM_VERSION__;
  try {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    return require('../package.json').version ?? 'unknown';
  } catch {
    try {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      return require('../../package.json').version ?? 'unknown';
    } catch {
      return 'unknown';
    }
  }
}

export interface CliInfo {
  /** Binary name as invoked, e.g. "ghcp-mem-agent". */
  name: string;
  /** One-line purpose shown after the name and version. */
  tagline: string;
  /** Usage lines, already indented. */
  usage: string[];
  /** Environment-variable lines, already indented. */
  env: string[];
}

/** Handle --version/-v and --help/-h; returns true when the process should exit. */
export function printCliInfo(args: readonly string[], info: CliInfo): boolean {
  const version = cliVersion();
  if (args.includes('--version') || args.includes('-v')) {
    process.stdout.write(`${version}\n`);
    return true;
  }
  if (args.includes('--help') || args.includes('-h')) {
    process.stdout.write(
      [
        `${info.name} ${version} — ${info.tagline}`,
        '',
        'Usage:',
        ...info.usage,
        '',
        'Environment:',
        ...info.env,
      ].join('\n') + '\n',
    );
    return true;
  }
  return false;
}
