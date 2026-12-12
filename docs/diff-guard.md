# Diff Guard (`v0.3.0`)

Diff Guard adds local Git diff inspection, explicit scope control, test-evidence tracking, and a Completion Guard (`Stop` hook) on top of `llmkit`'s command/secret hooks and file checkpoints, with zero external dependencies (Node.js 20+ and Git only).

When `.llmkit/diff-guard.json` is absent or `"enabled": false` (and no session is active), Diff Guard stays inactive and preserves `v0.2.0` behavior unchanged.

## Quick start

```text
npm run diff -- init --project "../my-app" --mode warn --scope "src/auth/**" --scope "tests/auth.test.ts"
npm run diff -- start --project "../my-app" --checkpoint "../my-app-baseline"
npm run diff -- status --project "../my-app"
npm run diff -- check --project "../my-app"
npm run diff -- report --project "../my-app"
npm run diff -- compat
```

When linked via npm (`npm link`), invoke the same CLI with `llmkit-diff`.

## Configuration (`.llmkit/diff-guard.json`)

```json
{
  "enabled": true,
  "mode": "warn",
  "scope": {
    "enforce": true,
    "requireApprovalForExpansion": true,
    "include": ["src/auth/**", "tests/auth.test.ts"],
    "exclude": []
  },
  "limits": {
    "maxChangedFiles": 15,
    "maxDeletedFiles": 0,
    "maxChangedLines": 500
  },
  "protectedPaths": [
    ".env",
    ".env.*",
    ".github/workflows/**",
    "package.json"
  ],
  "checks": {
    "secrets": true,
    "dependencyChanges": true,
    "testDeletion": true,
    "configChanges": true,
    "branchChanges": true,
    "requireTestEvidence": true,
    "testCommands": []
  },
  "completion": {
    "maxStopBlocksPerFingerprint": 2,
    "maxTotalStopBlocks": 5
  },
  "autoRollback": false
}
```

### Modes

| Mode | Behavior |
|---|---|
| `observe` | Records changes and diagnostics without emitting warnings or blocking edits/completion. |
| `warn` (default) | Reports scope, diff, test-evidence, and limit violations without blocking normal edits. Tampering with `.llmkit/**` or state integrity still fails closed. |
| `strict` | Blocks out-of-scope/protected writes in `PreToolUse` and blocks completion in `Stop` until violations are fixed or explicitly approved. |

`autoRollback` is enforced to remain `false`: Diff Guard never executes destructive automatic rollbacks and never overwrites developer work.

### Task Guard & Surgical Recovery (`v0.4.0`, opt-in)

`.llmkit/diff-guard.json` also accepts optional `tasks`, `recovery`, `verification`, and `checkpoints` sections (all disabled by default; existing `v0.3.0` files stay valid without migration). When `tasks.enabled: true`, active task scope, budgets, checkpoint coverage, and task-bound verification flow through the same `PreToolUse`, `PostToolUse`, and `Stop` Completion Guard pipeline (including per-fingerprint and global anti-loop caps). See [task-diff.md](task-diff.md), [smart-checkpoints.md](smart-checkpoints.md), and [surgical-recovery.md](surgical-recovery.md).

## What Diff Guard inspects

1. **Session baseline & pre-existing work:** `llmkit-diff start` captures `HEAD`, branch, Git index stage entries and modes, plus SHA-256 digests of every pre-existing dirty or untracked file. Untouched pre-existing developer work is reported as preserved and never counted against the session. Further edits to previously dirty files are detected by content hash delta.
2. **Scope & protected paths:** Normalizes Windows/Linux separators, rejects `..` traversal and symlinks/junctions escaping the project root, checks authorized globs (`In scope` vs `Out of scope`), and always protects `.llmkit/**`.
3. **Automatic diff checks:** Detects modified, added, deleted, renamed, staged, and permission-changed files, branch/HEAD switches mid-session, added credentials (via `secret-scan` without printing values), dependency manifest/lockfile edits, unexpected configuration edits, deleted test files, test-weakening markers (`.skip`, `.only`, `xit`, `@unittest.skip`, net removed tests/assertions), and configurable file/line/deletion limits.
4. **Test evidence tracking (`PostToolUse`):** Links recognized test commands (`npm test`, `npm run check`, `node --test`, `vitest`, `jest`, `pytest`, `unittest`, `go test`, `cargo test`, `dotnet test`, or custom `checks.testCommands`) to the exact `diffFingerprint` tested, rejects failure-masking wrappers (`|| true`, `; exit 0`, `; <trailing>`, `&& <post-test-cmd>`, pipes like `| cat`/`| Out-Null`, `--passWithNoTests`, `--help`/`--collect-only`/`--listTests`, `node -e ... --test`, `-ErrorAction SilentlyContinue`), rejects zero-test runs, invalidates prior passing evidence after subsequent code edits (including mid-session commits), and records `exitSource` (`host-exit-code` vs `runner-summary-heuristic` for hosts like Codex `0.173.0` whose `Bash` `PostToolUse` omits a numeric exit code). An exit code of `0` confirms the recorded check passed on that diff fingerprint; it does not guarantee the absence of bugs.
5. **Completion Guard (`Stop`) with anti-loop caps:** Blocks premature completion in `strict` mode (or on integrity tampering) while enforcing both `maxStopBlocksPerFingerprint` (default `2`) and global `maxTotalStopBlocks` (default `5`). When a cap is reached, completion is allowed with explicit status `UNVERIFIED` or `VIOLATIONS_PENDING`, never `PASS` and never automatic rollback.
6. **Checkpoint integration:** Passing `--checkpoint <new-external-dir>` to `llmkit-diff start` delegates to [checkpoint.mjs](../scripts/checkpoint.mjs) to snapshot pre-existing dirty/untracked files outside the repo and prints the manual recovery command in `llmkit-diff report`.

## Human exception approval (`llmkit-diff approve`)

```text
llmkit-diff approve --project "../my-app" --scope "src/payments/**" --reason "Authorized refactor" --confirm-human
```

- `guard-bash` and `PreToolUse` block agent shell attempts to invoke mutating `llmkit-diff` commands (`approve`, `init`, `start`, `stop`) or modify/delete `.llmkit` policy/state files (while keeping read-only `status`, `check`, `report`, `compat` and read-only file inspection allowed).
- `llmkit-diff approve` refuses execution when known agent runtime environment markers are present (`CLAUDECODE`, `CODEX_THREAD_ID`, `CODEX_CI`, `CODEX_SANDBOX`, `LLMKIT_AGENT_SESSION`, etc.).
- **Important:** `process.stdin.isTTY` does **not** prove human presence (an agent can spawn a pseudoterminal). For stronger integrity against same-privilege processes, rely on the host client's native permission prompts and optionally set an external `LLMKIT_DIFF_STATE_DIR` (outside the workspace) and `LLMKIT_DIFF_SECRET` (HMAC-SHA256 signing key not exposed to the agent).

## Client hook contracts & compatibility

| Event | Claude Code (`hooks/hooks.json`) | Codex (`hooks/codex.json`) |
|---|---|---|
| `PreToolUse` | `Bash\|PowerShell` (`guard-bash.mjs`, exit `2` blocks); `Write\|Edit\|MultiEdit` (`secret-scan.mjs` + `diff-pre-tool.mjs`, exit `2` blocks) | `^(Bash\|apply_patch)$` (`codex-pre-tool.mjs`, JSON `permissionDecision: "deny"`) |
| `PostToolUse` | `Bash\|PowerShell\|Write\|Edit\|MultiEdit` (`diff-post-tool.mjs`, JSON `additionalContext`) | `^(Bash\|apply_patch)$` (`codex-post-tool.mjs`, JSON `additionalContext`) |
| `Stop` | `diff-stop.mjs` (JSON `decision: "block"` or `systemMessage` on cap) | `codex-stop.mjs` (JSON `decision: "block"` or `systemMessage` on cap) |

## Technical boundaries and security limits

- **Not a sandbox:** Diff Guard is a local workflow guardrail, **not** an OS sandbox and **not** a hard security boundary against processes running with the same filesystem permissions.
- **Explicit policy required:** Scope detection relies on configured patterns (`scope.include`); no deterministic hook can infer unstated user intent.
- **Heuristics & shell coverage:** Command guards inspect literal commands; dynamically computed strings, aliases, custom scripts, or tools outside the configured matchers can bypass `PreToolUse` (though file changes are still detected afterward by `PostToolUse` and `Stop` Git inspection).
- **Host dependency:** Hooks enforce only when loaded and trusted by a compatible Claude Code or Codex client version. Keep host sandboxing and native permission prompts enabled.
