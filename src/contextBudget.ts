import { createHash } from 'node:crypto';

export function estimatedContextTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, 'utf8') / 4);
}

export function fitContextBlocks(
  prefix: string,
  blocks: readonly string[],
  suffix: string,
  maxTokens: number,
): {
  text: string;
  omitted: number;
} {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 1) throw new Error('Invalid context budget');
  const kept: string[] = [];
  if (estimatedContextTokens(prefix + suffix) > maxTokens)
    return { text: '', omitted: blocks.length };
  for (const block of blocks) {
    if (estimatedContextTokens(prefix + [...kept, block].join('\n\n') + suffix) <= maxTokens)
      kept.push(block);
  }
  return { text: prefix + kept.join('\n\n') + suffix, omitted: blocks.length - kept.length };
}

export interface BudgetedResults<T> {
  count: number;
  results: T[];
  receipt: { sha256: string; measurement: string; maxTokens: number; omitted: number };
}

/** Receipt-bearing envelope for the first `kept` of `items`. */
export function budgetEnvelope<T>(
  items: readonly T[],
  kept: readonly T[],
  maxTokens: number,
): BudgetedResults<T> {
  return {
    count: kept.length,
    results: [...kept],
    receipt: {
      sha256: createHash('sha256').update(JSON.stringify(kept)).digest('hex'),
      measurement: 'utf8-bytes/4-estimate',
      maxTokens,
      omitted: items.length - kept.length,
    },
  };
}

/**
 * Fit a complete response to `maxTokens`. `build` returns the whole response
 * for a candidate prefix of `items`, so envelope fields and receipts count
 * against the budget, not just the results. Throws when even an empty response
 * is over budget, so an overrun is never returned silently.
 */
export function fitToBudget<T, R>(
  items: readonly T[],
  maxTokens: number,
  build: (kept: readonly T[]) => R,
): { response: R; omitted: number } {
  const measure = (kept: readonly T[]): number =>
    estimatedContextTokens(JSON.stringify(build(kept), null, 2));
  const minimum = measure([]);
  if (minimum > maxTokens) {
    throw new Error(
      `maxTokens ${maxTokens} is below the minimum response size of ${minimum} estimated tokens`,
    );
  }
  const kept: T[] = [];
  for (const item of items) {
    kept.push(item);
    if (measure(kept) > maxTokens) kept.pop();
  }
  return { response: build(kept), omitted: items.length - kept.length };
}

export function budgetResults<T>(items: readonly T[], maxTokens = 1200): BudgetedResults<T> {
  if (!Number.isSafeInteger(maxTokens) || maxTokens < 128 || maxTokens > 32000) {
    throw new Error('maxTokens must be an integer between 128 and 32000');
  }
  return fitToBudget(items, maxTokens, (kept) => budgetEnvelope(items, kept, maxTokens)).response;
}
