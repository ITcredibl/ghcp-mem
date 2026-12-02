/**
 * Heuristic session quality gate. Pure module, no vscode/lm.
 *
 * The capture pipeline can produce thin or noisy sessions (e.g. a single
 * file_open with no real progress). Persisting and re-injecting those
 * degrades future suggestions. We score each session on cheap, local
 * signals and let callers drop or down-weight low-quality memories
 * before they hit the store or the startup context.
 */
import { CompressedSession } from './types';

export interface QualityResult {
  score: number;
  reasons: string[];
}

interface Signal {
  label: string;
  weight: number;
  test: (s: CompressedSession) => boolean;
}

const SIGNALS: Signal[] = [
  {
    label: 'summary>=60chars',
    weight: 0.15,
    test: (s) => (s.summary?.trim().length ?? 0) >= 60,
  },
  {
    label: 'hasGroundedDecision',
    weight: 0.25,
    test: (s) =>
      (s.decisions?.length ?? 0) > 0 &&
      Array.isArray(s.decisionEvidence) &&
      s.decisionEvidence.some((ev) => Array.isArray(ev) && ev.length > 0),
  },
  {
    label: 'hasProblemOrKeyFile',
    weight: 0.15,
    test: (s) => (s.problemsSolved?.length ?? 0) > 0 || (s.keyFiles?.length ?? 0) > 0,
  },
  {
    label: 'rawEvents>=3',
    weight: 0.1,
    test: (s) => (s.rawEventCount ?? 0) >= 3,
  },
  {
    label: 'observationTypeKnown',
    weight: 0.1,
    test: (s) => s.observationType !== 'unknown',
  },
  {
    label: 'lmCompressed',
    weight: 0.1,
    test: (s) => s.compressorMode === 'lm',
  },
  {
    label: 'keyTopics>=1',
    weight: 0.1,
    test: (s) => (s.keyTopics?.length ?? 0) >= 1,
  },
  {
    label: 'notTruncated',
    weight: 0.05,
    test: (s) => !s.eventLogTruncated,
  },
];

/**
 * Ceiling for captures that carry no content: a single unclassified editor
 * event with no decisions, problems, key files or outcomes. Without the cap,
 * the summary, topic and truncation signals alone reach the injection floor.
 */
const CONTENT_FREE_CEILING = 0.2;

function isContentFree(session: CompressedSession): boolean {
  return (
    session.observationType === 'unknown' &&
    (session.rawEventCount ?? 0) <= 1 &&
    (session.decisions?.length ?? 0) === 0 &&
    (session.problemsSolved?.length ?? 0) === 0 &&
    (session.keyFiles?.length ?? 0) === 0 &&
    (session.outcomes?.length ?? 0) === 0
  );
}

/**
 * Ceiling for passive micro-sessions (v1.26.0): zero files edited, nothing
 * decided or solved, and barely any events — a tab close, a lone git-status
 * check. These used to clear the injection floor on incidental signals alone
 * (keyFiles from file_close, a long auto-summary, a known chore type) and
 * filled the auto-injected brief with noise. Below the default
 * qualityFloor (0.3), so they are flagged lowQuality and never injected;
 * they stay on disk for audit unless qualityPersistFloor drops them.
 *
 * Research sessions are deliberately spared: reading widely produces many
 * events and key files, which fails the thresholds below. A pre-v1.26
 * session has no editedFileCount — unknown activity is never treated as
 * passive.
 */
const PASSIVE_SESSION_CEILING = 0.25;
const PASSIVE_MAX_EVENTS = 4;
const PASSIVE_MAX_KEY_FILES = 2;

function isPassiveMicroSession(session: CompressedSession): boolean {
  return (
    session.editedFileCount === 0 &&
    (session.decisions?.length ?? 0) === 0 &&
    (session.problemsSolved?.length ?? 0) === 0 &&
    (session.outcomes?.length ?? 0) === 0 &&
    (session.rawEventCount ?? 0) <= PASSIVE_MAX_EVENTS &&
    (session.keyFiles?.length ?? 0) <= PASSIVE_MAX_KEY_FILES
  );
}

export function scoreSessionQuality(session: CompressedSession): QualityResult {
  let score = 0;
  const reasons: string[] = [];
  for (const sig of SIGNALS) {
    if (sig.test(session)) {
      score += sig.weight;
      reasons.push(`+${sig.weight} ${sig.label}`);
    }
  }
  if (isContentFree(session) && score > CONTENT_FREE_CEILING) {
    score = CONTENT_FREE_CEILING;
    reasons.push(
      `capped at ${CONTENT_FREE_CEILING}: single editor event with no decisions, problems, key files or outcomes`,
    );
  }
  if (isPassiveMicroSession(session) && score > PASSIVE_SESSION_CEILING) {
    score = PASSIVE_SESSION_CEILING;
    reasons.push(
      `capped at ${PASSIVE_SESSION_CEILING}: no files edited, nothing decided or solved, ≤${PASSIVE_MAX_EVENTS} events`,
    );
  }
  return { score: Math.min(1, Math.max(0, score)), reasons };
}
