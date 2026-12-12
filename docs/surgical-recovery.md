# Surgical Recovery (`v0.4.0`)

**Keep the good changes. Undo the bad ones.**

Surgical Recovery lets the developer reverse only the unwanted AI-generated changes (a whole task, selected files, selected diff hunks, or with history a single recorded operation) without losing the rest of the task, earlier or later tasks, pre-existing uncommitted work, staged content or untracked files.

## Why not just restore a snapshot?

| | Whole-tree rollback to a snapshot | Task-aware selective recovery |
|---|---|---|
| Unit | Every file back to one point in time | One task's contribution, a file, a hunk or an operation |
| Same-file good + bad edits | Both are lost | Keep the good hunk, revert the bad one |
| Later tasks / later developer edits | Lost unless re-applied | Preserved when they do not overlap; conflicts reported otherwise |
| Uncommitted work at task start | Depends on what the snapshot captured | Restored to the developer's version, not HEAD |
| Git index | Often reset | Never modified |

## Workflow

```text
llmkit-task diff task-004                      # hunk ids, scope, coverage
llmkit-task undo task-004 --hunk h6edcbda461f2 # preview only, never modifies files
llmkit-task undo task-004 --outside-scope --dry-run
llmkit-task recovery apply plan-012 --confirm 3f9c0a1b2d4e   # developer only
llmkit-task verify
```

Granularities (subset enabled via `recovery.granularity`):

| Level | Selector | Behavior |
|---|---|---|
| Task | `undo <task>` | Reverses every change *attributed* to the task. Unattributed edits are listed as excluded. |
| File | `--file <path>` (repeatable) | Restores the baseline if the file is unchanged since the task; otherwise reverses only the task's hunks. Recreates deleted files and removes created files (with `--approve-deletions`). |
| Hunk | `--hunk <id>` (repeatable) | Reverses selected textual hunks; unselected hunks in the same file stay. |
| Operation | `--operation <op-id>` | Requires `checkpoints.history`. Reverses one recorded operation; later edits to the same lines raise `CONFLICT_DEPENDENT_OPERATION`. |
| Outside scope | `--outside-scope` | Only files where a task scope violation was established. It cannot detect unrelated changes inside the authorized scope. |

`llmkit-task review` offers the same selection interactively in a terminal (`inspect`, `select`, `keep`, `clear`, `preview`, `exit`) and `--select h1,h2` non-interactively. Selection only produces a preview.

## Hunk model and reverse application

For each textual file the immutable delta stores the original and endpoint hashes, encoding and line-ending classification, and per hunk: preimage, postimage, up to three context lines on each side, file-boundary anchors and a deterministic id derived from task id, path, baseline/endpoint hashes, preimage, postimage, context and an occurrence index. Line numbers are presentation only.

To reverse a hunk, llmkit verifies the stored delta, validates the target path, hashes the current file, and:

- if the file still equals the task endpoint, uses the recorded position;
- otherwise searches for the exact postimage plus context; exactly one match is required. Zero matches → `CONFLICT_CONTENT_CHANGED` (refined to `CONFLICT_OVERLAPPING_HUNKS` when a later task touched the file, or `CONFLICT_EXTERNAL_MODIFICATION`); more than one → `CONFLICT_AMBIGUOUS_CONTEXT`.

All selected hunks are located against the current file before any change, overlapping regions are rejected, and the candidate is built in memory, hashed and recorded in the plan. No three-way merge runs and no conflict markers are ever written. Lines are split keeping their terminators, so CRLF/LF and missing final newlines round-trip byte-exactly. Binary files, UTF-16 and other non-UTF-8 text, and files with credential-shaped content support whole-file recovery only.

Given `original A`, task changes `B + C`, rollback of `C` yields `A + B`. If B and C cannot be separated, llmkit reports it instead of restoring A.

### Dependency warnings

Deliberately shallow and deterministic: a reverted hunk that declared an identifier still referenced after recovery produces `DEPENDENCY_POSSIBLE`; reverted and kept hunks within three lines produce `ADJACENT_HUNKS`. llmkit does not claim to understand semantic dependencies; every applied recovery requires fresh verification.

## Conflict Guard

Every plan compares the task baseline, the immutable endpoint, the current working tree, the current index entry and HEAD/branch. Codes: `CONFLICT_CONTENT_CHANGED`, `CONFLICT_OVERLAPPING_HUNKS`, `CONFLICT_AMBIGUOUS_CONTEXT`, `CONFLICT_FILE_REPLACED`, `CONFLICT_RENAME_COLLISION`, `CONFLICT_BRANCH_CHANGED`, `CONFLICT_INDEX_CHANGED` (at apply), `CONFLICT_EXTERNAL_MODIFICATION`, `CONFLICT_MISSING_BASELINE`, `CONFLICT_CORRUPTED_CHECKPOINT`, `CONFLICT_UNSAFE_PATH`, `CONFLICT_ENCODING_UNSUPPORTED`, `CONFLICT_DEPENDENT_OPERATION`.

The only conflict policy is `skip`: conflicting items or hunks are skipped and reported; eligible ones may proceed (status `PARTIAL`). There is no forced overwrite.

## Plans and authorization

A plan has an immutable id and records the task, selection, expected current hashes, expected result hashes, operations, conflicts, warnings, index entries, HEAD/branch, the policy hash and creation time, sealed with a digest. The confirmation token is derived from that digest, so approving means approving those exact bytes.

`recovery apply`:

- is refused inside known agent runtimes (`CLAUDECODE`, `CODEX_*`, `LLMKIT_AGENT_SESSION`, …) and blocked by the hooks (`task-guard-self-authorize`);
- requires `--confirm <token>`, plus `--approve-deletions` when it removes files created by the task;
- is single-use, and refused while a different task is active;
- revalidates the policy hash, HEAD/branch, every path, file identity, content hash and index entry, and recomputes every candidate from scratch before the first mutation. Any drift invalidates the whole plan (`PLAN_INVALIDATED`) and requires a new preview.

Environment checks and tokens are workflow guardrails, not proof of human identity; rely on the client's native permission prompts as well.

## Transactions and recovery-of-recovery

Apply sequence: lock → validate all targets → preserve current contents → write journal → per file `PENDING → APPLYING → APPLIED → VERIFIED | FAILED` with a time-of-use identity/hash re-check, temp file + atomic rename in the same directory, read-back hash verification → final status `COMPLETED | PARTIAL | FAILED` → ledger records `recovery` and `evidence-invalidated`.

An interrupted transaction stays visible (`llmkit-task recovery history`, status `APPLYING`) and blocks `VERIFIED_FOR_CONFIGURED_CHECKS`. llmkit never claims global filesystem atomicity and never resumes or rolls back an interrupted transaction automatically.

Because the pre-recovery state is preserved (unless it contains credential-shaped content, in which case `--accept-unpreserved` is required), a mistaken selection can itself be undone:

```text
llmkit-task recovery history task-004
llmkit-task recovery undo recovery-004 --dry-run
llmkit-task recovery apply plan-013 --confirm <token>
```

## Limits

- Local locks serialize llmkit operations only; they cannot stop other processes from editing the same files between checks. The final re-check narrows, but does not eliminate, that window.
- Recovery coverage exists only for files captured before a supported write. Shell edits without a prior checkpoint, excluded files and corrupted objects are reported, never guessed.
- Not a version-control system: no history browsing, merging or branching.
