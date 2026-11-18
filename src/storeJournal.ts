/**
 * Store format 3, the append-only journal. The design was approved by the owner on
 * 2026-11-17, and docs/STORAGE_DECISION.md describes it. No writer uses this module yet,
 * and no user data is migrated by it.
 *
 * File layout: a header line, then one record per line:
 *   GHCPMEM-JOURNAL 3
 *   <first 16 hex digits of SHA-256(payload)> <payload as single-line JSON>
 *
 * A damaged or incomplete final line is a torn tail from an interrupted append. Replay
 * ignores it, and a writer must truncate the file to `validBytes` before appending. A
 * damaged line followed by more data is corruption, so replay refuses the file.
 */
import { createHash } from 'node:crypto';

export const JOURNAL_VERSION = 3;
const HEADER = `GHCPMEM-JOURNAL ${JOURNAL_VERSION}\n`;
const CHECKSUM_LENGTH = 16;

export interface JournalReplay {
  records: string[];
  /** Bytes up to the end of the last valid record. */
  validBytes: number;
  /** True when a damaged or incomplete final line was ignored. */
  tornTail: boolean;
}

function checksumOf(payload: string): string {
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, CHECKSUM_LENGTH);
}

export function encodeJournalHeader(): string {
  return HEADER;
}

export function encodeJournalRecord(payload: string): string {
  if (payload.includes('\n')) throw new Error('Journal payloads must be single-line JSON');
  return `${checksumOf(payload)} ${payload}\n`;
}

export function replayJournal(text: string): JournalReplay {
  if (!text.startsWith(HEADER)) {
    throw new Error(`Journal header is missing or is not version ${JOURNAL_VERSION}`);
  }
  const records: string[] = [];
  let position = HEADER.length;
  let validEnd = HEADER.length;
  while (position < text.length) {
    const end = text.indexOf('\n', position);
    const finalLine = end === -1 || end + 1 === text.length;
    const line = end === -1 ? '' : text.slice(position, end);
    const payload = line.slice(CHECKSUM_LENGTH + 1);
    const intact =
      line.length > CHECKSUM_LENGTH &&
      line[CHECKSUM_LENGTH] === ' ' &&
      checksumOf(payload) === line.slice(0, CHECKSUM_LENGTH);
    if (!intact) {
      if (finalLine) break;
      throw new Error(
        `Journal record at offset ${position} fails its checksum before the end of the file`,
      );
    }
    records.push(payload);
    position = end + 1;
    validEnd = position;
  }
  return {
    records,
    validBytes: Buffer.byteLength(text.slice(0, validEnd), 'utf8'),
    tornTail: validEnd < text.length,
  };
}
