import { Writable } from 'node:stream';

const NOISE_PATTERNS = [
  /^\[AgentHost\] No signed-in session resolved for resource:/,
  /^\[AgentHostCustomizationMarketplace\] Unable to load session-bound SDK installation receipts/,
  /^\[ChatModelSelection\] event=no-model-at-toolbar-build/,
  /^\(node:\d+\) \[DEP0169\] DeprecationWarning:/,
  /^\[main .*?\] \[AgentHost:stderr\] \(node:\d+\) \[DEP0169\] DeprecationWarning:/,
  /^\(Use `Code(?: Helper(?: \(Plugin\))?)? --trace-deprecation/,
  /^\[RemoteAgentHost\] Reconciling:/,
  /^Settings Sync: Account status changed from uninitialized to unavailable/,
  /^\[AccountPolicyGate\] apply:/,
  /^\[SessionsRecentWorkspaces\] Timed out loading workspace history/,
  /^Via 'product\.json#extensionEnabledApiProposals'/,
];

function isNoise(line) {
  return NOISE_PATTERNS.some((pattern) => pattern.test(line));
}

/** Remove known-benign VS Code host chatter from a captured output string. */
export function filterHostNoise(text) {
  return text
    .split(/(?<=\n)/)
    .filter((line) => !isNoise(line))
    .join('');
}

/** Forward a child-process stream line-by-line, dropping known-benign VS Code host chatter. */
export function createQuietHostStream(target) {
  let pending = '';
  return new Writable({
    write(chunk, _encoding, callback) {
      pending += chunk.toString();
      for (;;) {
        const newline = pending.indexOf('\n');
        if (newline < 0) break;
        const line = pending.slice(0, newline + 1);
        pending = pending.slice(newline + 1);
        if (!isNoise(line)) target.write(line);
      }
      callback();
    },
    final(callback) {
      if (pending && !isNoise(pending)) target.write(pending);
      callback();
    },
  });
}
