# Optional Codex hooks

llmkit ships a local `PreToolUse` hook adapter for Codex covering `Bash` and `apply_patch`. It checks literal commands for high-risk patterns and inspects **added** lines in patches for credential-shaped secrets. Patches that remove an existing credential stay allowed, and diagnostics never print matched secret values.

Requires Node.js 20 or newer in the hook execution environment. Choose one of the two routes below; enabling both on the same project runs the hook twice. Skill installation via `setup` does not configure hooks.

## Local plugin

From the llmkit checkout, run `npm run hook-check` to test the packaged launcher locally with synthetic inputs. It does not install or trust the hook. To install in a Codex client that supports local marketplaces:

```text
codex plugin marketplace add "<absolute-path-to-llmkit>"
codex plugin add llmkit@llmkit
```

Start a fresh session and inspect `/hooks` in the CLI or **Settings > Hooks** in the app. Installing a plugin does not grant hook trust: review the command and hook scripts before authorizing execution. Codex requires re-review when packaged files change.

The compatibility manifest `.codex-plugin/plugin.json` points explicitly to `hooks/codex.json`. On Windows under Codex CLI `0.167.0-alpha.3.2` and `0.173.0-alpha.4.1`, keeping only `.codex-plugin/plugin.json` (without a root `plugin.json`) allows clean installation and `/hooks` discovery in an isolated profile.

## Per-project configuration

```text
npm run hook-check -- --project
node scripts/hook-check.mjs --emit-project-config
```

The second command prints JSON only. Review it and merge the `PreToolUse` entry into the target project's `.codex/hooks.json` without replacing existing hooks. Open `/hooks` to review and trust the entry. The generated command pins the absolute path of this llmkit checkout and verifies the SHA-256 digests of the hook scripts before running them; if you move the checkout or modify scripts, regenerate and review the config.

## Verification

On Windows under Codex CLI `0.167.0-alpha.3.2` and `0.173.0-alpha.4.1`, both the plugin route and project config register under `/hooks` with the expected `^(Bash|apply_patch)$` matcher, and both launchers pass allow/deny checks under `powershell.exe` with synthetic payloads.

The command guard inspects literal commands using PowerShell parsing on Windows and Bash parsing elsewhere.

References: [OpenAI hooks documentation](https://learn.chatgpt.com/docs/hooks) and [plugin packaging guide](https://developers.openai.com/plugins/build/plugins).
