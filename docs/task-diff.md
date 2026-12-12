# Task Guard and task-level diff (`v0.4.0`)

Task Guard separates an agent **session** from individual **tasks**. A session is a continuous interaction with an agent (and, when active, a Diff Guard session). A task is one explicitly started unit of work with its own scope, baseline, change budget, checkpoints, operation ledger, diff, verification evidence and recovery history.

Task Guard is **opt-in**. With `tasks.enabled` absent or `false`, every hook behaves exactly as in `v0.3.0` and no task state is written.

## Enable

Add to `.llmkit/diff-guard.json` (the Diff Guard policy must itself be enabled):

```json
{
  "enabled": true,
  "mode": "warn",
  "tasks": { "enabled": true, "defaultProfile": "standard", "unknownMutationPolicy": "warn" },
  "recovery": { "enabled": true, "granularity": ["task", "file", "hunk"] },
  "verification": { "commands": { "test": "npm test" } },
  "checkpoints": { "history": false, "maxFileBytes": 8388608, "maxTaskBytes": 268435456, "captureFailure": "warn" }
}
```

Validation rejects contradictory or unsafe settings, for example `recovery.enabled` without `tasks.enabled`, `allowAutomaticRollback: true`, `previewRequired: false`, `conflictPolicy` other than `skip`, `allowConcurrentTasksPerWorktree: true`, `requireExplicitBoundary: false`, `"operation"` granularity without `checkpoints.history`, or `verification.requireBuild` without a build command. Existing `v0.3.0` files remain valid without migration.

## Lifecycle

```text
llmkit-task start --name "Fix authentication" --profile micro --scope "src/auth/**"
# ...the agent works...
llmkit-task review            # read-only, interactive in a terminal
llmkit-task verify            # runs configured checks, records native exit codes
llmkit-task finish            # freezes the immutable task delta
```

- Boundaries are explicit. A user message never opens or closes a task, and natural language is never interpreted as a boundary.
- One writable active task per Git worktree. A second `start` fails with exit code `3`; concurrent `start` calls are serialized by a lock so exactly one wins. Independent worktrees (including ones sharing an external state directory) keep independent task indexes.
- `start`, `finish` and `abandon` are developer actions; the hooks block agents from running them (`task-guard-tamper`).
- Lifecycle states: `ACTIVE`, `COMPLETED`, `ABANDONED`. Completion status is tracked separately (`VERIFIED_FOR_CONFIGURED_CHECKS`, `UNVERIFIED`, `VIOLATIONS_PENDING`), and recovery state is separate again (`NOT_RESTORED`, `PARTIALLY_RESTORED`, `FULLY_RESTORED`, `RECOVERY_CONFLICT`, `RECOVERY_UNAVAILABLE`). A task can be completed without being verified and partially restored after completion. Interrupted recovery transactions are tracked in the recovery journal.

## Baselines

At `start`, the task records HEAD, branch, Git worktree identity, index stage entries, every pre-existing staged/unstaged/untracked path with a SHA-256 fingerprint, the effective scope and the policy hash. HEAD is never assumed to be the recovery state: if the developer had uncommitted edits (version B) when the task began, recovery restores B, not HEAD (A).

File contents are captured **lazily** (see [smart-checkpoints.md](smart-checkpoints.md)).

## The task diff

```text
llmkit-task diff                       # active task (live) or latest task
llmkit-task diff task-004 --stat
llmkit-task diff task-004 --file src/auth/login.ts
llmkit-task diff task-004 --json
```

The task diff compares each file's task baseline with its endpoint, using llmkit's own deterministic Myers line diff (no `git diff`, so repository diff drivers and textconv filters never run). For an active task the endpoint is the current file (a *live* delta). `finish` freezes an **immutable** delta; reviewing a completed task never recomputes it from the working tree, so later tasks cannot contaminate it.

Output includes changed files, added/removed lines, hunks with stable ids, files outside the task scope, protected paths, dependency/config/test changes, recovery coverage, and unknown or unattributed changes. Credential-shaped lines are redacted, and files whose contents match the secret scanner have no stored textual hunks.

Covered change kinds: modified, created, deleted, renamed (structural delete+create pair), binary, mode (restored on POSIX for whole-file recovery), staged and unstaged edits, mid-task commits and pre-existing dirty files.

### Attribution

| Value | Meaning |
|---|---|
| `OBSERVED_AGENT_OPERATION` | A supported edit tool (Claude `Write`/`Edit`/`MultiEdit`, Codex `apply_patch`) wrote the file, with PreToolUse/PostToolUse evidence. |
| `OBSERVED_DURING_TASK` | The file changed while a non-read-only shell command ran during the task. Not proof that the agent made the change. |
| `PRE_EXISTING_DEVELOPER_CHANGE` | Dirty or untracked at task start and untouched since; reported as preserved, never counted. |
| `EXTERNAL_OR_UNATTRIBUTED` | Changed during the task without any supporting tool evidence (editor, background process, unobserved shell). |

Budgets and scope violations count only `OBSERVED_*` changes. Unattributed changes are listed separately and excluded from task-level recovery unless selected explicitly with `--file`.

If someone edits a file **after** the agent's last supported operation on it, the task contribution ends at the last recorded agent state; recovery reverses only that contribution and keeps the later edit when it does not overlap. Edits made **between** two agent operations on the same file are absorbed into the next agent state and cannot be separated; the file is flagged `MIXED_EXTERNAL_EDITS`.

## Budgets (Scope Guard 2.0)

| Profile | Files | Lines | Deletions |
|---|---|---|---|
| `micro` | 5 | 150 | 0 |
| `standard` | 20 | 800 | 3 |
| `refactor` | 100 | 5000 | 20 |

These are configurable engineering defaults (`tasks.profiles`), never chosen automatically from the wording of a request. The report shows both the **net task delta** and **cumulative activity** (supported operations, observed mutations, distinct touched paths, unknown shell mutations), so repeatedly editing and restoring a file is visible. Repeated hook events with the same tool-use id are de-duplicated.

In `strict` mode, PreToolUse denies supported writes outside the task scope and writes that would exceed the file budget (counted as touched files before the write). Net line and deletion budgets are evaluated by the Completion Guard. `warn` reports, `observe` records.

## Scope expansion

```text
llmkit-task scope request --path "src/payments/**" --reason "shared validation helper"   # agent may run
llmkit-task scope approve scope-001 --confirm <token>                                     # developer only
```

A request records the task id, requested paths, reason, current diff summary, existing and requested scope and budget changes, sealed with a digest. Approval must quote the request token, is refused inside agent runtimes, and is blocked by the hooks (`task-guard-self-authorize`). An environment variable or TTY is not treated as proof of a human.

## Unknown shell mutations

Shell commands cannot always be mapped to targets before they run. Commands are classified as read-only (small allowlist), verification (recognized test runners) or potentially mutating. `tasks.unknownMutationPolicy`:

- `warn` (default): allowed; files that change are attributed `OBSERVED_DURING_TASK`, coverage becomes `PARTIAL`, and files without an earlier checkpoint are reported as not recoverable.
- `block`: potentially mutating commands are denied while a task is active, so edits go through supported tools.

llmkit never fabricates a pre-write checkpoint after the fact and never falls back to `git reset` or whole-tree restoration.

## Exit codes (`llmkit-task`)

| Code | Meaning |
|---|---|
| `0` | Success |
| `1` | Policy violation, authorization refused, or `finish` with `VIOLATIONS_PENDING` |
| `2` | Invalid input |
| `3` | Conflict (including an already active task) |
| `4` | Unsupported capability |
| `5` | Partial recovery |
| `6` | Internal or integrity failure |

Read-only commands and recovery previews accept `--json`.
