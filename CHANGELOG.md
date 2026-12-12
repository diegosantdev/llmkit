# Changelog

## 0.4.0: Surgical Recovery (Task-Level Diff, Smart Checkpoints & Verification Gate)

### Added
- **Task Guard & task-level diff (`scripts/tasks/engine.mjs`, `scripts/tasks/store.mjs`, `scripts/tasks/textdiff.mjs`):**
  - Explicit task boundaries (`llmkit-task start|finish|abandon`) separate from continuous sessions, with one writable active task per Git worktree and independent per-worktree state.
  - Immutable per-task baselines (`baseline.json`) preserving developer uncommitted/staged/untracked work (`version B`, never assuming `HEAD`), plus immutable historical task deltas (`delta.json`) frozen at completion so later tasks never contaminate earlier reports.
  - Zero-dependency deterministic Myers line diff (`textdiff.mjs`) with stable content-derived hunk identifiers, exact CRLF/LF preservation, binary/UTF-16 classification, and no execution of repository external diff drivers or `textconv` filters.
  - Smart Checkpoints 2.0: lazy first-write capture before supported mutations (`Write`/`Edit`/`MultiEdit`/`apply_patch`), content-addressed gzip object store with SHA-256 verification, optional per-operation intermediate history (`checkpoints.history`), secret/sensitive-path exclusion, and explicit coverage diagnostics (`COMPLETE_FOR_SUPPORTED_TARGETS`, `PARTIAL`, `UNAVAILABLE`, `CORRUPTED`).
  - Scope Guard 2.0 task budgets (`micro`, `standard`, `refactor`), cumulative mutation activity vs net delta tracking, and developer-only scope expansion (`scope request` / `scope approve --confirm <token>`).
  - Attribution separating `OBSERVED_AGENT_OPERATION`, `OBSERVED_DURING_TASK`, `PRE_EXISTING_DEVELOPER_CHANGE`, and `EXTERNAL_OR_UNATTRIBUTED`, plus `tasks.unknownMutationPolicy` (`warn` | `block`) for shell commands.
- **Surgical Recovery engine (`scripts/tasks/recovery.mjs`):**
  - Four selective recovery granularities: task, file, individual hunk (`--hunk`), and recorded operation (`--operation`, with `checkpoints.history`), plus `--outside-scope` for established scope violations.
  - Conflict Guard 2.0 (`CONFLICT_*` categories, strict `skip` policy, no silent overwrites, no conflict markers, no automatic Git commits/stashes/resets, Git index always preserved).
  - Immutable, single-use recovery plans bound to exact current/expected hashes, index entries, HEAD/branch, and policy hash; any drift invalidates the plan (`PLAN_INVALIDATED`).
  - Developer-only `recovery apply --confirm <token>` (plus `--approve-deletions` for task-created files) with per-file crash-visible journals, pre-recovery preservation for recovery-of-recovery (`recovery undo`), and automatic invalidation of prior verification (`TEST_EVIDENCE_STALE`).
- **Verification Gate 2.0 & `llmkit-task` CLI (`scripts/task.mjs`):**
  - Independent verification dimensions (scope, diff, checkpoints, test/build/lint/type-check), explicit `NATIVE_EXIT_CODE` vs `RUNNER_SUMMARY_HEURISTIC` vs `UNAVAILABLE` provenance, `llmkit-task verify [<task-id>]`, terminal-native `llmkit-task review` (interactive and `--select`), structured `llmkit-task report`, and stable exit codes (`0`-`6`).
  - Integrated into the existing `PreToolUse`, `PostToolUse`, and `Stop` hooks (no duplicate hook pipeline) and `guard-bash.mjs` (`task-guard-self-authorize` and `task-guard-tamper`).
- **Tests, benchmarks & docs:** `scripts/task.test.mjs`, `scripts/task-recovery.test.mjs`, `scripts/task-security.test.mjs`, `scripts/task-benchmark.mjs`, [docs/task-diff.md](docs/task-diff.md), [docs/smart-checkpoints.md](docs/smart-checkpoints.md), [docs/surgical-recovery.md](docs/surgical-recovery.md), and updated `validate.yml` CI matrix (`ubuntu-latest`, `windows-latest`, `macos-latest` × Node 20/22/24).

### Compatibility
- Zero new external dependencies; preserves all 21 skills, 2 review agents, 3 slash commands, legacy `llmkit-checkpoint`, and all `v0.3.0` Diff Guard policies and behavior.
- Opt-in: when `tasks.enabled` is absent or `false`, all hooks preserve `v0.3.0` behavior unchanged and write no task state.

## 0.3.0: Diff Guard

### Added
- **Diff Guard engine (`scripts/diff-guard/`):**
  - `policy.mjs`: configurable `.llmkit/diff-guard.json` schema (`observe`, `warn`, `strict` modes), portable Windows/Linux glob matching, configurable file/deletion/line limits, `protectedPaths`, and immutable `.llmkit/**` protection (`autoRollback` locked to `false`).
  - `store.mjs`: exclusive file locking (`diff-guard.lock` with stale-lock recovery), atomic temp-file writes (`fsync` + `rename`), SHA-256 tamper-evident envelopes, optional HMAC-SHA256 authentication (`LLMKIT_DIFF_SECRET`) and external state directory (`LLMKIT_DIFF_STATE_DIR`), plus segment-by-segment symlink/junction and traversal checks.
  - `git-inspect.mjs`: full session baseline (`HEAD`, branch, Git index stage/modes, SHA-256 of pre-existing dirty/untracked files), session-delta detection (modified, added, deleted, renamed, staged, permission changes, branch/HEAD switches, symlink escapes, previously dirty files modified mid-session), added-line secret scanning, dependency/config change detection, test deletion/weakening detection, and explicit `NO_GIT` diagnostics.
  - `evidence.mjs`: hash-chained test evidence ledger (`test-evidence.json`) linking each test execution to the exact `diffFingerprint`, rejecting failure-masking commands (`|| true`, `; exit 0`, `--passWithNoTests`, `-ErrorAction SilentlyContinue`), invalidating evidence after subsequent code edits, and distinguishing executed, passed, and verified scope.
  - `evaluator.mjs`: pre-tool path validation, full diff evaluation, and Completion Guard (`Stop`) with dual anti-loop limits (`maxStopBlocksPerFingerprint: 2` and global `maxTotalStopBlocks: 5`) exiting with explicit `UNVERIFIED` or `VIOLATIONS_PENDING` instead of looping or returning `PASS`.
- **`llmkit-diff` CLI (`scripts/diff-guard.mjs`):** `init`, `start` (with optional external `--checkpoint` integration via `scripts/checkpoint.mjs`), `status`, `check`, `report`, `approve` (refusing known agent runtime envs; documenting that TTY is not proof of human identity), `stop`, and `compat` (explicit incompatible runtime/client version diagnostics).
- **Client hooks (`PreToolUse`, `PostToolUse`, `Stop`):**
  - Claude Code (`hooks/hooks.json`): `diff-pre-tool.mjs`, `diff-post-tool.mjs`, `diff-stop.mjs`, plus `guard-bash.mjs` rules blocking `llmkit-diff approve` self-approval and direct shell tampering with `.llmkit/diff-*.json`.
  - Codex (`hooks/codex.json`): `codex-pre-tool.mjs` (`apply_patch` path checks + `guard-bash` + `secret-scan`), `codex-post-tool.mjs`, `codex-stop.mjs`, and updated SHA-256-pinned project hook generation in `scripts/hook-check.mjs`.
- **Tests & docs:** `scripts/diff-guard.test.mjs`, expanded `scripts/hooks.test.mjs`, [docs/diff-guard.md](docs/diff-guard.md), updated compatibility, verification and Codex hook records.

### Compatibility
- Zero new external dependencies; keeps the 21 existing skills unchanged.
- Fully backwards-compatible with `0.2.0`: when `.llmkit/diff-guard.json` is absent or disabled and no session is active, Diff Guard hooks act as silent no-ops while `guard-bash` and `secret-scan` continue unchanged.

## 0.2.0

- 21 focused workflow skills, 2 review agents, 3 slash commands, `setup`/`doctor`/`--update`/`--uninstall` lifecycle with `.llmkit/install.json` ownership tracking, out-of-repo SHA-256 `checkpoint` CLI, Claude Code and Codex `PreToolUse` hooks, 24 behavior scenarios (`evals/cases.json`) and isolated Git workflow benchmark (`scripts/benchmark.mjs`).
