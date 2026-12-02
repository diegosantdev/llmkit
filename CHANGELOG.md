# Changelog

## 0.3.0 — Diff Guard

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
