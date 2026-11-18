# Storage decision record: shared store

Status: format 2 is in use. The owner approved the storage design on 2026-11-17. Its codec is implemented and tested, no writer uses it, and no user data is migrated. Migration gates 2 to 7 below must be implemented and tested before any user data changes.
Date: 2026-11-16 (design approved 2026-11-17)

## Context

One shared file, `~/.ghcp-mem/sessions.json`, is read and written by the VS Code extension, the MCP server, and the CI seeder. The constraints that shape the choice:

- No native dependencies. `npm install` compiles nothing.
- No open ports and no daemon.
- The CI matrix runs Node 20 on Ubuntu and Windows.
- Changes to user data need explicit approval (see the migration gate below).

## Options evaluated

| Option | Concurrency | Native build | Node 20 (CI) | Verdict |
| --- | --- | --- | --- | --- |
| JSON file, lock, atomic rename (current) | Writers take turns under one lock; readers see whole commits | None | Yes | Kept and hardened in this change |
| `node:sqlite` | Transactional | None | Not available: it is absent from the Node 20 runtime CI uses | Rejected for now; revisit when the CI floor moves |
| `better-sqlite3` | Transactional | Native compile | Yes | Rejected by the no-native-dependencies rule |
| `sql.js` (SQLite compiled to WASM) | Still needs the file lock; every change rewrites the whole database image | None | Yes | Rejected: no concurrency gain over the current lock, and a larger rewrite |
| Append-only journal with per-record checksums and compaction | Writers append under the lock; an interrupted tail is detectable | None | Yes | Proposed as the next step; needs the approval below |

## Decision

Keep the version 2 JSON format. This change adds no format change and migrates no user data.

What changed in the write path, all without a format change:

- The lock records an owner token. The holder refreshes the lock every 5 seconds. A lock that has not been refreshed for 30 seconds belongs to a holder that crashed or stopped. Release, and removal of an abandoned lock, check the owner first, so one writer cannot delete another's lock.
- Every commit goes through `writeStoreFileAtomic`: the temp file is flushed to disk before the rename, and it is removed if the write fails. Temp files left behind by a crashed commit are swept under the lock.
- The MCP server, the CI seeder, and the extension all commit through that one function. Before this change there were three separate writers.

## What is tested

- An interrupted commit leaves the last committed snapshot readable.
- An abandoned lock is broken after it goes stale. A slow live holder keeps its lock.
- Release never removes a lock that another writer took over.
- Restore, replace-import, clear-workspace, and retention each tombstone what they remove. A merge never revives a deleted memory.
- The MCP server and the CI seeder write through the same commit path (their test files and the production bundles run against it).

## Residual risks

- Durability after power loss depends on the operating system and filesystem honouring the flush. The code flushes; that behaviour is not tested here.
- Breaking a stale lock compares the lock's identity just before removal. A window of a few microseconds remains between that check and the unlink. The 30-second threshold is far above any real hold time, but the window is not closed.
- The heartbeat runs on the event loop. A holder that blocks for longer than 30 seconds without yielding can still lose its lock.
- Each write reads and merges the whole file, so the cost grows with the store. Only the 1,000-session benchmark (warm p99 about 5 ms) has been measured.

## Migration gate

No format change happens until these are approved in writing:

1. The new on-disk format and its version number.
2. An encrypted backup of the current file, taken before migration.
3. Version detection, so older and newer readers fail clearly instead of misreading the file.
4. A single-writer migration lock.
5. A compatibility window for older readers.
6. A verified rollback that restores the backup byte for byte.
7. No automatic purge of the original store.

## Format 3 (journal): specification

The owner approved the storage design direction on 2026-11-17. The concrete format below was written after that approval. Review it before a writer uses it. The codec is `src/storeJournal.ts`, and its tests cover what is described here.

- Header: `GHCPMEM-JOURNAL 3`, then one record per line.
- Record: the first 16 hex digits of SHA-256 over the payload, a space, then the payload as single-line JSON.
- A damaged or incomplete final line is a torn tail. Replay ignores it and reports it. A writer truncates the file to the reported valid length, under the store lock, before it appends.
- A damaged line followed by more data is corruption. Replay refuses the file rather than guessing.
- Encryption wraps each payload with the existing storage envelope. It is not part of the codec.
- Compaction writes a complete new journal to a temp file, flushes it and renames it into place, as the current commit path does.

Implemented and tested: encoding, replay, torn-tail detection, and the corruption and version refusals.

Not implemented: any reader or writer in the extension, the MCP server or the CI seeder; compaction; migration; the encrypted backup; version-aware readers; the migration lock; rollback. Gates 2 to 7 apply to all of them.
