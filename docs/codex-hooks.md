# Optional Codex hooks

llmkit ships local Codex hook adapters for `PreToolUse`, `PostToolUse`, and `Stop` in `hooks/codex.json`:

- **`PreToolUse` (`^(Bash|apply_patch)$`):** checks literal shell commands for high-risk patterns and Diff Guard tampering/self-approval attempts, inspects **added** lines in `apply_patch` for credential-shaped secrets (removing an exposed secret stays allowed; values are never printed), and validates `apply_patch` target paths against active Diff Guard policy.
- **`PostToolUse` (`^(Bash|apply_patch)$`):** when Diff Guard is active, inspects Git changes against the session baseline and records hash-chained test evidence bound to the current diff fingerprint.
- **`Stop` (lifecycle event, no matcher):** when Diff Guard is active, runs Completion Guard with per-fingerprint (`2`) and global (`5`) anti-loop caps, emitting `decision: "block"` in `strict` mode or `systemMessage` (`UNVERIFIED` / `VIOLATIONS_PENDING`) when a cap is reached.

When `.llmkit/diff-guard.json` is absent or disabled and no Diff Guard session is active, `PostToolUse` and `Stop` act as silent no-ops, preserving `v0.2.0` behavior.

Requires Node.js 20 or newer and Git 2.20+ in the hook execution environment (check with `npm run diff -- compat`). Choose one of the two routes below; enabling both on the same project runs the hooks twice. Skill installation via `setup` does not configure or trust hooks.

## Local plugin

From the llmkit checkout, run `npm run hook-check` to test the packaged launchers locally with synthetic inputs across `PreToolUse`, `PostToolUse`, and `Stop`. It does not install or trust the hooks. To install in a Codex client that supports local marketplaces (`>= 0.167.0`):

```text
codex plugin marketplace add "<absolute-path-to-llmkit>"
codex plugin add llmkit@llmkit
```

Start a fresh session and inspect `/hooks` in the CLI or **Settings > Hooks** in the app. Installing a plugin does not grant hook trust: review the commands and hook scripts before authorizing execution. Codex requires re-review when packaged files change.

The compatibility manifest `.codex-plugin/plugin.json` points explicitly to `hooks/codex.json`. On Windows under Codex CLI `0.167.0-alpha.3.2`, `0.173.0-alpha.4.1`, and `0.177.3`, keeping only `.codex-plugin/plugin.json` (without a root `plugin.json`) allows clean installation and `/hooks` discovery in an isolated profile.

## Per-project configuration

```text
npm run hook-check -- --project
node scripts/hook-check.mjs --emit-project-config
```

The second command prints JSON only. Review it and merge the `PreToolUse`, `PostToolUse`, and `Stop` entries into the target project's `.codex/hooks.json` without replacing existing hooks. Open `/hooks` to review and trust the entries. Each generated command pins the absolute path of this llmkit checkout and verifies the SHA-256 digests of all 16 hook, Diff Guard, and Task Guard scripts before running; if you move the checkout or modify scripts, regenerate and review the config.

## Boundaries and verification

- **Heuristics, not a sandbox:** The command guard inspects literal commands using PowerShell parsing on Windows and Bash parsing elsewhere. Dynamic commands, aliases, scripts, or tools outside `^(Bash|apply_patch)$` can bypass `PreToolUse` (though file changes are still detected on `PostToolUse` and `Stop` Git inspection). Keep Codex's built-in sandbox and approval policies enabled.
- **Discovery vs live execution:** `npm run hook-check` tests the launchers offline with synthetic JSON payloads. Separate real runtime discovery (`hooks/list`) and live model turn execution results are tracked in [verification.md](verification.md).

References: [OpenAI hooks documentation](https://learn.chatgpt.com/docs/hooks) and [plugin packaging guide](https://developers.openai.com/plugins/build/plugins).
