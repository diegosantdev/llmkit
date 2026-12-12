# Compatibility and evidence

The installer copies files and `doctor` checks installed file integrity against this checkout.

## Capability matrix

| Capability | Codex project copy | Claude project copy | Codex local plugin | Claude local plugin |
|---|---|---|---|---|
| Skills | `.agents/skills/`, core or full | `.claude/skills/`, core or full | Plugin `skills/` | Plugin `skills/` |
| Review agents | Not installed | `.claude/agents/` in full | No adapter | Plugin `agents/` |
| Workflow commands | Invoke skills directly | `.claude/commands/llmkit/` in full | Invoke skills directly | Plugin `commands/` |
| Safety hooks (`PreToolUse`) | Separate opt-in `.codex/hooks.json` | Not configured | `hooks/codex.json`, separate trust review | `hooks/hooks.json` |
| Diff Guard (`PostToolUse` + `Stop`) | Separate opt-in `.codex/hooks.json` + `.llmkit/diff-guard.json` | CLI (`llmkit-diff`) only; no auto hooks | `hooks/codex.json` + `.llmkit/diff-guard.json` | `hooks/hooks.json` + `.llmkit/diff-guard.json` |
| Task Guard & Surgical Recovery (`v0.4.0`) | Opt-in `tasks.enabled` + `recovery.enabled` via `.codex/hooks.json` & `llmkit-task` | CLI (`llmkit-task`) only; no auto hooks | `hooks/codex.json` + `.llmkit/diff-guard.json` | `hooks/hooks.json` + `.llmkit/diff-guard.json` |
| Evidence | Files tested; v0.3.0 project hook discovery & live E2E tested; v0.4.0 automated & launcher checks (real-client v0.4.0 E2E pending where CLI is absent) | Files tested | Local install, v0.3.0 3-event discovery, v0.4.0 launcher smoke & SHA-256 pinning (16 scripts) | Manifest, script & Git Bash contract tests (v0.3.0 + v0.4.0) |

### Client hook contract differences

Do not assume Claude Code and Codex behave identically:

- **PreToolUse blocking contract:** Claude Code (`hooks/hooks.json`) intercepts `Bash|PowerShell` and `Write|Edit|MultiEdit` and blocks on **exit code `2`** with diagnostics on `stderr`. Codex (`hooks/codex.json`) intercepts `^(Bash|apply_patch)$` and blocks on **exit code `0`** with JSON `hookSpecificOutput.permissionDecision: "deny"`.
- **PostToolUse context injection & exit status:** Both clients accept `hookSpecificOutput.additionalContext` on `stdout` (`exit 0`), though tool payload shapes differ significantly. Claude Code / structured JSON hosts provide numeric exit codes (`tool_response.exitCode` / `exit_code`). In real Codex CLI (`0.173.0-alpha.4.1` and `0.177.3`), `PostToolUse` for `Bash` passes `tool_response` as a raw stdout/stderr string with no numeric exit code field; `llmkit` therefore falls back to strict runner-summary verification (`exitSource: "runner-summary-heuristic"` / `RUNNER_SUMMARY_HEURISTIC`, requiring an unmasked/unchained/unpiped test runner command, at least 1 passing test, 0 failures, and no shell/runner errors) and rejects empty, ambiguous, or zero-test outputs.
- **Stop (Completion Guard):** Both clients support lifecycle `Stop` hooks (without a tool matcher) using `{ "decision": "block", "reason": "..." }` to request continued work and `stop_hook_active` to indicate re-entry, while `llmkit` also enforces persistent per-fingerprint (`2`) and global (`5`) stop-block caps inside `.llmkit/diff-session.json` (or the active task record under `.llmkit/tasks/`).
- **Version diagnostics:** Run `npm run diff -- compat` (or `llmkit-diff compat --json`) to check Node.js (`>= 20.0.0`), Git (`>= 2.20.0`), Codex CLI (`>= 0.167.0`), and Claude Code CLI (`>= 1.0.0`) with explicit `INCOMPATIBLE_*` diagnostics when an older runtime is detected.
- **Backwards compatibility:** When `.llmkit/diff-guard.json` is absent or `"enabled": false` (with no active session), `PostToolUse` and `Stop` hooks are silent no-ops and `v0.2.0` behavior is preserved. When `tasks.enabled` is absent or `false`, `v0.3.0` Diff Guard behavior is preserved and no task state is created.
- **Task Guard (`v0.4.0`) client contract notes:** Pre-write checkpoint capture runs inside `PreToolUse` for Claude `Write|Edit|MultiEdit` and Codex `apply_patch`. Shell `PreToolUse` runs both `guard-bash` (blocking `llmkit-task start|finish|abandon`, `recovery apply`, and `scope approve`) and Task Guard's `unknownMutationPolicy` (`warn` or `block`). Verification evidence recorded from `PostToolUse` keeps native exit codes (`NATIVE_EXIT_CODE`) distinct from runner-summary heuristics (`RUNNER_SUMMARY_HEURISTIC`, e.g. Codex `0.173.0`/`0.177.3` string `tool_response`) and never upgrades heuristic evidence. Codex CLI `0.177.3` runtime discovery and E2E scenarios A-H are verified on Windows (see [verification.md](verification.md)); Claude Code `hooks/hooks.json` is verified via manifest, unit/integration, and Git Bash contract tests.

## Install behavior

- Run setup from the toolkit directory with an explicit existing `--project`, `--target agents|codex|claude|both`, and optionally `--profile core|full`. `agents` installs portable Agent Skills under `.agents/skills/`; `core` is eight skills only; `full` is the default. Doctor uses the same selection. When linked via npm, `llmkit-setup`, `llmkit-doctor`, `llmkit-checkpoint`, `llmkit-diff` and `llmkit-task` expose the same local CLIs.
- `--dry-run` lists each create or eligible update without writing. Files already present and equivalent to this checkout are preserved. An existing matching file is not silently claimed by the installer.
- Explicit `--update` permits replacing previously written files recorded in `.llmkit/install.json` (tolerating LF/CRLF-only line-ending conversions on Markdown). `outdated` means eligible; `conflict` means modified or unmanaged. Any conflict, including redirected destinations, aborts the plan.
- Project settings, existing `AGENTS.md`/`CLAUDE.md`, global directories and hooks are not changed by setup. Templates stay available in this checkout for deliberate adaptation.
- Profiles never remove files on their own. To remove managed files for a selected `--target`, preview with `--uninstall --dry-run` and then run `--uninstall`: only unmodified managed files matching `.llmkit/install.json` (including LF/CRLF-equivalent Markdown) are deleted, user edits or linked paths abort the plan, remaining targets keep their ledger entries, and empty `.llmkit`/target directories are pruned only when clean. Pre-ledger installs have no ownership proof: when a legacy file conflicts, review and reconcile it yourself. A handled write failure triggers a rollback when the newly written bytes are still unchanged; an abrupt interruption can leave a lock to inspect.
- Doctor reports installed file content and status. A Markdown difference limited to LF/CRLF is `equivalent`; setup preserves those bytes. Updates and uninstalls also treat LF/CRLF-only Markdown differences as unmodified against `.llmkit/install.json`, while any real edit or non-Markdown byte change still triggers a conflict.

## Check in the real client

1. Start a fresh session in a disposable project using the intended client/version and record its version.
2. Confirm `start-here` is listed. For copied Claude commands in full, check `/llmkit:start`; for core use `/start-here`. For Codex, invoke `$start-here` directly.
3. Ask for a small reversible edit and observe the relevant check. Then use a selected [behavior scenario](../evals/scenarios.md), recording actual actions and results.
4. Inspect the hook listing. For Codex see [the local plugin and project configuration guide](codex-hooks.md). Validate credential blocking using fake values generated at runtime in a disposable project. Do not test deletion against a real root/home or use live credentials.
5. Record file presence, runtime discovery, hook execution and behavior results separately. Report failures and unavailable capabilities.

Loading copied skills and the plugin together can advertise duplicates. Do not enable both Codex hook routes for the same project. See the [verification record](verification.md) for automated test coverage and launcher checks.

## Primary format/runtime references

Accessed 2026-11-06:

- [Agent Skills specification](https://agentskills.io/specification): skill layout and metadata. The local 400-character description and 120-line body limits are stricter repository conventions.
- [Claude Code local plugin loading](https://code.claude.com/docs/en/plugins/create#load-a-plugin-for-one-session): `--plugin-dir` loads the plugin for that session.
- [Claude Code skill and command naming](https://code.claude.com/docs/en/skills#how-a-skill-gets-its-command-name): project command subdirectories create colon-qualified names.
- [Claude Code hooks reference](https://code.claude.com/docs/en/hooks): host lifecycle, tool names, input payloads and exit-code behavior, including native PowerShell commands.
- [OpenAI hook reference](https://learn.chatgpt.com/docs/hooks) and [plugin packaging](https://developers.openai.com/plugins/build/plugins) (2026-11-11): native Codex payloads, matchers and trust review.
