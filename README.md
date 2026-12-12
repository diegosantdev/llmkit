# llmkit

**Open-source safety, verification and surgical recovery layer for AI coding agents (`v0.4.0`).** Control task scope, verify changes and selectively undo unwanted edits without losing your good work.

**Keep the good changes. Undo the bad ones.**

21 focused skills, 2 review agents, local file checkpoints, optional Codex and Claude Code hooks, **Diff Guard** (`v0.3.0`), and **Task Guard + Surgical Recovery** (`v0.4.0`), with zero external package dependencies (Node.js 20+ and Git only).

## Prevent → Track → Verify → Recover

- **Task Guard & Surgical Recovery (`v0.4.0`, opt-in):** track explicit tasks independently within a session, capture pre-write file baselines automatically on supported edits (preserving pre-existing developer work, staged changes and later tasks), inspect immutable task diffs, and selectively undo a task, file, individual diff hunk or recorded operation with conflict detection and recovery-of-recovery.
- **Diff Guard (`v0.3.0`, opt-in):** enforce authorized file scopes, detect deletions, added secrets, dependency/config changes and weakened tests, link unmasked test evidence to the exact diff fingerprint, and block premature completion with bounded anti-loop caps.
- **Local setup:** preview files, choose 8 core skills or the full set, update only unchanged files recorded by the installer, and cleanly uninstall per target when needed.
- **Proportional process:** no spec ceremony for a typo, no repeated approval for already authorized work.
- **Manual checkpoints:** snapshot explicit working files and verify/recover their bytes to a new directory without touching Git (`llmkit-checkpoint`).
- **Focused safety:** credential scanning includes examples and comments; command guards cover representative Bash and PowerShell hazards plus Diff Guard / Task Guard self-authorization and tamper attempts.
- **Evidence:** automated regression and security suites, behavior evaluation rubrics, isolated Git workflow benchmarks, and reproducible Task Guard/Surgical Recovery benchmarks.

See [CHANGELOG.md](CHANGELOG.md), [docs/task-diff.md](docs/task-diff.md), [docs/smart-checkpoints.md](docs/smart-checkpoints.md), [docs/surgical-recovery.md](docs/surgical-recovery.md), [docs/diff-guard.md](docs/diff-guard.md), and the [ecosystem audit of 18 projects](docs/ecosystem-audit.md) plus [architecture comparison](docs/gap-analysis.md).

## Install locally

Node.js 20 or newer. From this toolkit directory, point to an **existing project**:

```text
npm run setup -- --project "../my-app" --target codex --dry-run
npm run setup -- --project "../my-app" --target codex
npm run doctor -- --project "../my-app" --target codex
```

Choose `--target agents`, `codex`, `claude` or `both`; add `--profile core` for 8 skills without review agents or slash commands. `full` remains the default. Add `--json` for structured output. If linked via npm (`npm link` or `npx`), `llmkit-setup` and `llmkit-doctor` invoke the same local entrypoints. No downloads or global settings changes are required by setup.

| Target | Files installed |
|---|---|
| `agents` or `codex` | Skills in `.agents/skills/<name>/` |
| Claude Code | Skills in `.claude/skills/<name>/`, agents in `.claude/agents/`, commands in `.claude/commands/llmkit/` |
| Both | Both layouts |

The preview lists files without writing. For upgrades, preview with `--update --dry-run`, then use `--update` when the plan is correct. Only unmodified managed files recorded in `.llmkit/install.json` can be updated or uninstalled; Markdown files differing only by LF/CRLF line endings still qualify. Pre-existing files are never adopted just because they match. Actual edits, links and unmanaged conflicts abort installation; matching Markdown with different LF/CRLF is left alone. Profile changes do not remove previously installed files. To remove managed files for a target without touching user edits, unmanaged files or other clients, preview with `--uninstall --dry-run` and then run `--uninstall`.

In Codex, request `$start-here` with your task. In Claude Code, use `/llmkit:start <task>` in the full copy layout or `/start-here` in core. `doctor` uses the same target/profile to verify installed files against this checkout. See [compatibility and verification](docs/compatibility.md).

### Codex hooks

The [Codex hooks guide](docs/codex-hooks.md) explains local plugin and project routes, the launcher check, and hook review in the client.

### Claude Code plugin, including hooks

Instead of the copied Claude layout, start Claude Code in your project with the absolute path to this toolkit:

```text
claude --plugin-dir "<absolute-path-to-llmkit>"
```

Then use `/llmkit:start`, `/llmkit:checkpoint` or `/llmkit:ship`. This is the documented [local plugin route](https://code.claude.com/docs/en/plugins/create#load-a-plugin-for-one-session); no GitHub account placeholder is needed. Check `/hooks` and the plugin listing in the host. Avoid loading both the copied Claude layout and the plugin in the same project.

## Skills

| Situation | Skills |
|---|---|
| Start and scope | [start-here](skills/start-here/SKILL.md), [spec-first](skills/spec-first/SKILL.md), [plan-small-steps](skills/plan-small-steps/SKILL.md), [brownfield-adopt](skills/brownfield-adopt/SKILL.md) |
| Implement | [test-first](skills/test-first/SKILL.md), [debug-root-cause](skills/debug-root-cause/SKILL.md), [dependency-reality-check](skills/dependency-reality-check/SKILL.md), [ui-quality-pass](skills/ui-quality-pass/SKILL.md) |
| Protect state and trust | [checkpoint-rollback](skills/checkpoint-rollback/SKILL.md), [db-migration-safety](skills/db-migration-safety/SKILL.md), [untrusted-input](skills/untrusted-input/SKILL.md), [stuck-loop-breaker](skills/stuck-loop-breaker/SKILL.md) |
| Review and release | [verify-before-done](skills/verify-before-done/SKILL.md), [review-diff](skills/review-diff/SKILL.md), [security-pass](skills/security-pass/SKILL.md), [license-audit](skills/license-audit/SKILL.md), [production-readiness](skills/production-readiness/SKILL.md), [ship-it](skills/ship-it/SKILL.md) |
| Coordinate and resume | [parallel-work](skills/parallel-work/SKILL.md), [context-budget](skills/context-budget/SKILL.md), [session-handoff](skills/session-handoff/SKILL.md) |

Review agents: [reviewer](agents/reviewer.md), [security-reviewer](agents/security-reviewer.md). Project templates: [AGENTS.md](templates/AGENTS.md.template), [CLAUDE.md](templates/CLAUDE.md.template), [PRODUCT.md](templates/PRODUCT.md.template), [DECISIONS.md](templates/DECISIONS.md.template), [HANDOFF.md](templates/HANDOFF.md.template). Adapt templates to real project commands; setup does not copy them.

## Diff Guard (`v0.3.0`)

Diff Guard is opt-in per project via `.llmkit/diff-guard.json` (default mode: `warn`; explicit `strict` mode blocks violations; `observe` logs only). When absent or disabled, `llmkit` preserves `v0.2.0` hook behavior unchanged.

```text
npm run diff -- init --project "../my-app" --mode warn --scope "src/auth/**" --scope "tests/auth.test.ts"
npm run diff -- start --project "../my-app" --checkpoint "../my-app-baseline"
npm run diff -- status --project "../my-app"
npm run diff -- check --project "../my-app"
npm run diff -- report --project "../my-app"
npm run diff -- compat
```

When linked via npm (`npm link`), invoke the same commands with `llmkit-diff`. Explicit exception approvals use `llmkit-diff approve --project "../my-app" --scope "..." --reason "..." --confirm-human` outside agent runtimes. See [the Diff Guard guide](docs/diff-guard.md) for policy options, test-evidence rules, anti-loop caps, and checkpoint recovery integration.

## Task Guard & Surgical Recovery (`v0.4.0`)

Enable per project in `.llmkit/diff-guard.json` (`"tasks": { "enabled": true }`, `"recovery": { "enabled": true }`). When disabled, `v0.3.0` behavior is preserved unchanged.

```text
llmkit-task start --name "Fix authentication" --profile micro --scope "src/auth/**"
# ...agent edits files; PreToolUse captures each file's baseline before its first write...
llmkit-task diff                          # task-specific diff & hunk IDs
llmkit-task review                        # interactive hunk review (read-only)
llmkit-task undo task-001 --hunk h6edcbda461f2 --dry-run
llmkit-task undo task-001 --outside-scope --dry-run
llmkit-task recovery apply plan-001 --confirm <token>   # developer only
llmkit-task verify                        # re-verify after recovery (previous evidence is stale)
llmkit-task finish                        # freeze immutable historical delta
llmkit-task report task-001
```

Why task-aware selective recovery differs from restoring a whole-tree snapshot:

- **Same-file precision:** revert an unwanted hunk (e.g. a deleted rate limiter) while keeping valid fixes in the same file.
- **Task isolation:** undoing Task A preserves non-overlapping changes from Task B, pre-existing uncommitted edits (version B, not `HEAD`), untracked files, and staged index entries; overlapping edits raise explicit `CONFLICT_*` errors instead of guessing.
- **Evidence-bound verification:** recovery automatically marks prior test evidence `TEST_EVIDENCE_STALE`; `llmkit-task report` separates scope, diff, checkpoint coverage, and native vs heuristic verification.

See [docs/task-diff.md](docs/task-diff.md), [docs/smart-checkpoints.md](docs/smart-checkpoints.md), and [docs/surgical-recovery.md](docs/surgical-recovery.md) for full configuration, conflict codes, authorization boundaries and limits.

## Hooks

When a compatible Claude Code or Codex host loads and trusts this plugin's hooks:

- **PreToolUse:**
  - **guard-bash** checks `Bash` and `PowerShell` calls for representative catastrophic literal commands (root/home deletion including `${env:USERPROFILE}`, unquoted `$IFS` splitting, joined `cmd` switches, protected-branch force pushes, download/decode-to-shell patterns) plus attempts to self-approve Diff Guard exceptions, self-authorize Task Guard recovery/scope (`llmkit-task recovery apply`, `scope approve`, `start`, `finish`, `abandon`), or tamper with `.llmkit/**`.
  - **secret-scan** checks new `Write`, `Edit` and legacy `MultiEdit` content (Claude Code) or added lines in `apply_patch` (Codex) for recognized credential shapes without echoing detected values.
  - **diff-pre-tool / codex-pre-tool** enforces `.llmkit/**` protection, symlink/traversal rejection, `protectedPaths`, authorized scope globs, Task Guard budgets/pre-write baseline capture, and `unknownMutationPolicy` (`warn` | `block`) on shell commands when active.
- **PostToolUse (`diff-post-tool` / `codex-post-tool`):** inspects Git changes against the session/task baseline, attributes supported edits vs shell mutations, and records hash-chained verification evidence bound to the exact diff/task fingerprint (rejecting failure-masking commands and preserving `NATIVE_EXIT_CODE` vs `RUNNER_SUMMARY_HEURISTIC` provenance).
- **Stop (`diff-stop` / `codex-stop`):** Completion Guard verifies diff, task budgets, scope, recovery transactions, and fresh verification evidence before finishing, with dual anti-loop caps (`2` per diff fingerprint, `5` global). When a cap is reached, it exits as `UNVERIFIED` or `VIOLATIONS_PENDING`, never `PASS` and never automatic rollback (`autoRollback` is enforced `false`).

Session switches `LLMKIT_GUARD=off`, `LLMKIT_SECRET_SCAN=off`, and `LLMKIT_DIFF_GUARD=off` disable the corresponding hook in the current session.

### Technical boundaries

- **Not a sandbox:** Hooks and Diff Guard are local workflow guardrails and heuristics, not an OS sandbox or a security boundary against processes running with the same filesystem permissions.
- **No automatic activation:** Copying skills via `setup` never enables hooks; hooks enforce only when explicitly loaded and trusted in a compatible client version.
- **Human approval & test limits:** `process.stdin.isTTY` does not prove human presence (agents can spawn pseudoterminals), and a test exit code of `0` only confirms the recorded command ran cleanly on that diff fingerprint. Keep host sandboxing, native approval prompts, and code review enabled.

## Recover selected files

Use `npm run checkpoint -- --help` (or `llmkit-checkpoint --help` when linked) from this checkout for `create`, `verify` and `recover`. Snapshots cover explicit working file bytes, including untracked files, and recovery writes only to a new directory. The [checkpoint guide](docs/checkpoint.md) has complete examples.

## Verify this toolkit

```text
npm run check
npm run evals -- list
npm run evals -- template --output observations.json
```

`check` validates toolkit structure and tests hooks, setup/update/uninstall/doctor, checkpoint recovery, Diff Guard, Task Guard, Surgical Recovery, validation and evaluation tooling. CI is configured for Linux, Windows and macOS on Node 20, 22 and 24. Run `npm run task-benchmark` to reproduce the v0.4.0 performance, precision, verification and storage benchmarks.

The [24 behavior scenarios](evals/scenarios.md) cover every skill and include controls for small edits, missing capabilities and offline verification. Record observations from real agent sessions and run `npm run evals -- score observations.json` to aggregate them; missing checks cannot pass and stale rubric digests are rejected.

The [matched workflow benchmark](evals/benchmark.md) creates isolated Git fixtures and grades six practical tasks from artifacts. See [the benchmark and guardrail results](docs/benchmark-results.md) and the [verification record](docs/verification.md) for current test coverage.

## Contribute and license

Read [SCOPE.md](SCOPE.md) and [CONTRIBUTING.md](CONTRIBUTING.md). Keep additions focused on observed failures, evidence and selective loading. [MIT](LICENSE).
