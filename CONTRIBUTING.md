# Contributing to GHCP-MEM

Thank you for your interest in contributing! This guide covers everything you need to get a dev build running, the project conventions, and the PR process.

---

## Table of contents

1. [Dev setup](#1-dev-setup)
2. [Project structure](#2-project-structure)
3. [Running tests](#3-running-tests)
4. [CI gates](#4-ci-gates)
5. [Coding conventions](#5-coding-conventions)
6. [Submitting a PR](#6-submitting-a-pr)
7. [Reporting bugs](#7-reporting-bugs)

---

## 1. Dev setup

**Prerequisites:**
- Node.js 20+
- VS Code 1.95+ (for the extension host)
- Git

```bash
git clone https://github.com/ITcredibl/ghcp-mem.git
cd ghcp-mem
npm install
```

**Compile and watch:**

```bash
npm run watch          # incremental build in watch mode
```

**Launch the extension in a VS Code Extension Development Host:**

- Open the repo in VS Code
- Press `F5` (or Run → Start Debugging)
- A new VS Code window opens with the extension loaded from `out/`

---

## 2. Project structure

| Path | Purpose |
|---|---|
| `src/extension.ts` | Entry point — lifecycle, commands, walkthroughs |
| `src/contextProvider.ts` | `@mem` chat participant and all slash commands |
| `src/contextStore.ts` | Persistent storage, indexing, eviction, backups |
| `src/contextCompressor.ts` | LM compression and git branch tagging |
| `src/searchCore.ts` | BM25 + RRF + recency scoring |
| `src/redactor.ts` | 30-rule secret/PII redaction |
| `src/mcpServer.ts` | Stand-alone stdio MCP server (27 tools) |
| `src/taskRuntime.ts`, `src/taskJournal.ts` | Task state machine and transactional revision history |
| `src/taskContext.ts`, `src/taskTools.ts` | Worktree-bound resume, context compiler and task MCP APIs |
| `src/timelinePanel.ts` | Visual Memory Timeline WebviewPanel |
| `src/sessionCodeLens.ts` | Inline file-history CodeLens |
| `src/validator.ts` | Codebase freshness validation |
| `src/types.ts` | Shared TypeScript interfaces |
| `src/test/` | Mocha/Node test suite |
| `scripts/` | CI eval, bench, smoke, and bundle scripts |

---

## 3. Running tests

```bash
npm test                  # full test suite (894 tests)
npm run test:tasks        # focused task continuity and recovery checks
npm run test:integration  # real Extension Development Host checks
npm run package:smoke     # package, install and restart-test the exact VSIX
npm run lint              # ESLint
npx tsc --noEmit          # type-check without emitting
```

To run a single test file:

```bash
npx mocha --require ts-node/register src/test/contextStore.test.ts
```

The test suite uses **Node's built-in test runner** (no Jest/Vitest). Tests do **not** require a running VS Code instance — they mock the VS Code API via `src/test/__mocks__/vscode.ts`. `npm test` points `HOME` and `USERPROFILE` at a temporary directory for the whole run, so no test reads or writes your real `~/.ghcp-mem` store. Stores only mirror to disk when they are given a mirror path, which only the extension does.

---

## 4. CI gates

Every PR runs the following pipeline on `ubuntu-latest`, `windows-latest`, and Node 20:

```
npm run format:check           # Prettier
npm run check:release          # version and doc consistency (strict on tags)
npm run lint
npm run typecheck
npm test
npm run eval:check             # synthetic corpus: recall@5 + MRR must not drop > 5%
npm run eval:gold              # curated gold corpus
npm run eval:paraphrase        # held-out paraphrase corpus
npm run eval:dev               # 200-query development set
npm run eval:frozen            # frozen validation set
npm run bench                  # search must stay < 50ms warm p99 at 1k sessions
npm run bundle:prod            # esbuild production bundle
npx @vscode/vsce package       # .vsix must build without warnings
npm run package:smoke          # exact installed artifact + restart persistence
                               # CI runs it on ubuntu (xvfb), windows and macOS
```

PRs that break any gate will not be merged.

The `semantic` job runs separately. It downloads the pinned, checksum-verified semantic model (`npm run semantic:setup`) and runs the model-dependent tests (`npm run semantic:test`) with `GHCP_MEM_REQUIRE_SEMANTIC=1`, so those tests must run rather than skip.

Eval gates run five corpora: synthetic (`eval:check`), curated gold
(`eval:gold`), held-out paraphrase (`eval:paraphrase`), the 200-query
DEVELOPMENT set (`eval:dev` — floors and semantic thresholds are tuned
against it, so it is deliberately NOT called held out), and the frozen
validation set (`eval:frozen` — measured once when committed; tuning against
it demotes it to dev status and requires authoring a new frozen set). The dev
and frozen gates also prove extension ↔ MCP retrieval parity and enforce the
false-positive-rate ceiling. After a release, `npm run check:artifact`
verifies the published GitHub Release vsix: checksum, version-in-artifact,
and byte-for-byte runtime-bundle parity against the tagged source.

### Run every gate locally before pushing

```
npm run verify        # format:check + lint + typecheck + test + check:release + all five eval gates + bench + bundle:prod
```

`npm run verify` runs the full gate set in one shot, so you reproduce CI before
you push. To catch the cheapest slips (formatting, lint) automatically, install
the opt-in git hook once:

```
npm run hooks:install   # adds a pre-commit hook running format:check + lint
```

The hook is dependency-free and never installs on `npm install` (the project
forbids postinstall scripts). Bypass a single commit with `git commit --no-verify`.

---

## 5. Coding conventions

- **TypeScript strict mode** — no `any`, no `!` non-null assertions without justification
- **No native dependencies** — the extension must work on any OS without build tools
- **No open ports** — all communication is VS Code IPC or stdin/stdout
- **Redact first** — any new capture path must run through `redactor.ts`
- **Tests required** — new modules need at least one unit test
- **Comments** — only for non-obvious logic; avoid noise comments
- **Commit messages** — conventional commit format: `feat:`, `fix:`, `docs:`, `chore:`, `test:`

---

## 6. Submitting a PR

1. Fork the repo and create a branch from `main`
2. Make your changes and ensure all gates pass locally
3. Open a PR against `main` with:
   - A clear description of **what** changed and **why**
   - References to any related issues (`Closes #123`)
   - Test coverage for new behaviour
4. A maintainer will review within a few days

For significant changes, open an issue first to discuss the approach.

---

## 7. Reporting bugs

Use the [Bug Report](.github/ISSUE_TEMPLATE/bug_report.md) template. Include:

- VS Code version (`Help → About`)
- GHCP-MEM version (Extensions sidebar)
- Steps to reproduce
- What you expected vs what happened
- Relevant output from the `GHCP-MEM` output channel (`View → Output → GHCP-MEM`)

---

## Code of conduct

Be respectful. Contributions of all experience levels are welcome.
