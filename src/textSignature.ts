import { createHash } from 'crypto';

/**
 * Content signature used to detect drift between capture time and now. Trailing
 * whitespace and blank lines are ignored, so saving or re-wrapping alone does not
 * count as a change. Pure, so the MCP bundle can verify sources too.
 */
export function semanticTextSignature(text: string): string {
  const normalized = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0)
    .join('\n');
  return createHash('sha256').update(normalized).digest('hex');
}
