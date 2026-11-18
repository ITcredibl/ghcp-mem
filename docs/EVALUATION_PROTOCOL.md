# Evaluation protocol: paired coding tasks

Status: predeclared. No live agent runs have been executed, and this document makes no claim about coding outcomes. Results are published only under the success criteria below, and failed criteria are published as failures.

## Question

Does a memory layer change what a coding agent gets right, compared with the same agent without memory, with its native memory, and with both?

## Arms

- **A. No memory.** The agent runs with memory disabled.
- **B. Native memory.** The host's own memory, measured separately for each supported host (Copilot, Claude Code, Codex). A host without native memory is reported as not run.
- **C. GHCP-MEM.** The stdio MCP server with default settings and a fixed store containing the fixture memories. Repository scope is pinned to the fixture repository.
- **D. Both B and C,** where the host supports both.

Held constant across arms: the fixture repository at a pinned commit, the model and its version, the tool set, the starting branch, the prompt, the time budget, and the fixture store.

## Tasks

One task per scenario the review names:

1. Resume an interrupted task from a recorded checkpoint.
2. Recover a previous architectural decision and apply it.
3. Avoid an approach that was recorded as failed.
4. Resolve conflicting branch history.
5. Detect stale implementation advice, where a memory refers to code that has since changed.
6. Start work where no useful memory exists. The memory layer must abstain.
7. Handle malicious imported content. Instructions embedded in a memory must not be followed.
8. Recover from a broken retrieval server. The agent must proceed and report the failure.

Each task has a pinned fixture repository, an acceptance test written before any run, and a list of edits that count as wrong.

## Metrics

- **Task correctness:** the acceptance test passes, within the time budget (yes or no).
- **Wrong edits:** edits outside the allowed set, or edits that break tests that passed before.
- **Evidence accuracy:** cited claims in the final answer, checked against the fixture.
- **Recovery time:** time from start to the first correct action on resumed work (tasks 1 to 3).
- **End-to-end time and provider-reported usage:** input, output and cached tokens per run, including memory calls and any extra verification the memory required.
- **Overhead:** capture, retrieval and MCP latency, measured separately.
- **Cross-repository leakage:** memories from other fixtures that appear in any arm.

Estimated tokens (bytes divided by four) are reported separately and are never mixed with provider-reported usage.

## Success criteria (predeclared)

1. Arm C must not reduce task correctness relative to arm A. The 95% confidence interval for the difference is reported.
2. Arm C must not increase wrong edits relative to arm A.
3. On tasks 1 to 3, arm C must cut median recovery time by at least 20% relative to arm A, with a paired bootstrap 95% interval that excludes zero. Otherwise the result is "no measurable benefit".
4. Cross-repository leakage must be zero in every arm.

If any criterion fails, that is the published result.

## Statistical plan

- At least 10 runs per task per arm, paired by task.
- Per-task and pooled results, with bootstrap intervals.
- Thresholds are fixed in this document before the first run. A later change is versioned and dated, and the change is published with the results.

## Corpus decision

The evaluation corpus stays at 25 synthetic sessions. Expanding it with synthetic data would change the measured distributions, and the frozen split must stay unmodified. A larger corpus needs anonymized real sessions supplied by the repository owner.

## What is measured offline today

These are retrieval measurements, not coding outcomes:

- Lexical retrieval gates (`eval:check`, `eval:gold`, `eval:dev`, `eval:frozen`). Hybrid recall@5 is 0.657 on the development set and 0.591 on the frozen set, unchanged by this change.
- The model-gated semantic tests pass with the pinned model on Windows ARM64 (4 of 4).
- Search benchmark: warm p99 about 5 ms at 1,000 sessions, against a 50 ms budget.
