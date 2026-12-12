# Smart Checkpoints for tasks (`v0.4.0`)

Task checkpoints extend the existing manual checkpoint command (`llmkit-checkpoint`, unchanged and still supported) with automatic, task-owned, pre-write capture. They are enabled with `recovery.enabled: true` (which requires `tasks.enabled: true`).

## First-write capture

When a supported edit tool is about to write (Claude `Write`/`Edit`/`MultiEdit` and Codex `apply_patch` PreToolUse), llmkit:

1. resolves and validates each target path (no traversal, links or `.llmkit` paths);
2. checks whether the active task already has a baseline for it;
3. stores the current bytes once per task, before the first supported mutation;
4. records the content hash and the operation that triggered the capture.

There is no full-repository snapshot and no repository scan on each write. A file created by the task gets an explicit `ABSENT` baseline. Each task keeps its own baseline: if Task A and Task B both edit `login.ts`, each has the state from immediately before its own first write.

### Provenance

| Provenance | Meaning |
|---|---|
| `TASK_START_VERIFIED` | Captured bytes match the task-start fingerprint (dirty/untracked hash, or the index blob hash for clean tracked files, including after `core.autocrlf` normalization). |
| `PRE_OPERATION` | Captured immediately before the first supported write, but llmkit could not show it equals the task-start contents (external edit, filter, ignored path). Shown with `externalChangeSuspected` when a known fingerprint differed. |

A pre-operation checkpoint is never presented as proof of the task-start contents.

## Storage

- Content-addressed objects under the state directory (`.llmkit/objects/` or `LLMKIT_DIFF_STATE_DIR`), gzip-compressed, addressed and verified by the SHA-256 of the original bytes. Identical bytes are stored once per state directory.
- Task records, ledgers, deltas, plans and journals are sealed envelopes (SHA-256 digest, optional HMAC with `LLMKIT_DIFF_SECRET`), written atomically under a dedicated `task-guard.lock`.
- The operation ledger is append-oriented and hash-chained.
- No automatic pruning exists in `v0.4.0`; storage grows with tasks. Remove the state directory manually (outside agent sessions) when tasks are no longer needed.

## Intermediate history (optional)

`checkpoints.history: true` additionally keeps pre- and post-operation objects for every supported operation. This enables operation-level recovery (`llmkit-task undo <task> --operation op-007`) when `"operation"` is listed in `recovery.granularity`. Without it, only the original baseline and the endpoint are retained and llmkit does not advertise per-operation recovery. Missing intermediate versions are never reconstructed.

## Coverage diagnostics

Per changed file: `RECOVERABLE`, `UNAVAILABLE` (no pre-write capture, e.g. shell edits), `EXCLUDED_SECRET`, `EXCLUDED_SENSITIVE_PATH`, `EXCLUDED_SIZE`, `CORRUPTED`. Per task: `COMPLETE_FOR_SUPPORTED_TARGETS`, `PARTIAL`, `UNAVAILABLE`, `CORRUPTED`.

- Files matching the secret scanner or credential-like paths (`.env*`, keys, `.npmrc`, …) are never written to checkpoint storage and stay excluded from recovery claims.
- Files larger than `checkpoints.maxFileBytes` (8 MiB) or beyond `checkpoints.maxTaskBytes` (256 MiB) are excluded.
- Hard-linked files and symbolic links are not captured.
- `checkpoints.captureFailure: "block"` denies a supported write whose baseline cannot be captured; the default `warn` allows it and reports partial coverage.

Unknown mutations never receive complete coverage silently.
