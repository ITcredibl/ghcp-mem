import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeJournalHeader, encodeJournalRecord, replayJournal } from '../storeJournal';

const byteLength = (text: string): number => Buffer.byteLength(text, 'utf8');

test('journal replay returns every record in order and the byte length of the valid prefix', () => {
  const payloads = ['{"id":"a"}', '{"id":"b","summary":"café"}', '{"id":"c"}'];
  const text = encodeJournalHeader() + payloads.map(encodeJournalRecord).join('');
  assert.deepEqual(replayJournal(text), {
    records: payloads,
    validBytes: byteLength(text),
    tornTail: false,
  });
});

test('an interrupted final append is reported as a torn tail and is not replayed', () => {
  const complete = encodeJournalHeader() + encodeJournalRecord('{"id":"a"}');
  const torn = complete + encodeJournalRecord('{"id":"b"}').slice(0, 12);
  assert.deepEqual(replayJournal(torn), {
    records: ['{"id":"a"}'],
    validBytes: byteLength(complete),
    tornTail: true,
  });
});

test('a damaged final line is a torn tail, but a damaged line followed by data is corruption', () => {
  const first = encodeJournalHeader() + encodeJournalRecord('{"id":"a"}');
  const damagedLast = first + encodeJournalRecord('{"id":"b"}').replace('"b"', '"x"');
  assert.equal(replayJournal(damagedLast).tornTail, true);
  const damagedMiddle = first.replace('"a"', '"z"') + encodeJournalRecord('{"id":"c"}');
  assert.throws(() => replayJournal(damagedMiddle), /fails its checksum before the end/);
});

test('a journal without the version 3 header is refused', () => {
  assert.throws(() => replayJournal('{"id":"a"}\n'), /version 3/);
  assert.throws(() => replayJournal('GHCPMEM-JOURNAL 4\n'), /version 3/);
});

test('journal payloads must be single-line JSON', () => {
  assert.throws(() => encodeJournalRecord('{"id":\n"a"}'), /single-line/);
});
