#!/usr/bin/env node
// Claude Code PostToolUse hook: records verified test runs and inspects post-tool Git diffs.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluatePostToolAction, readHookInput } from './diff-hook-common.mjs';

export function run(inputOverride = null, env = process.env) {
  let input = inputOverride;
  if (!input) {
    const parsed = readHookInput();
    if (!parsed.ok) {
      return 0;
    }
    input = parsed.input;
  }
  if (!['Bash', 'PowerShell', 'Write', 'Edit', 'MultiEdit'].includes(input?.tool_name)) {
    return 0;
  }
  const res = evaluatePostToolAction(input, { env });
  if (!res.active || !res.context) {
    return 0;
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        additionalContext: res.context,
      },
    }) + '\n',
  );
  return 0;
}

const isDirectRun = (url) => {
  try {
    return Boolean(process.argv[1]) && realpathSync.native(resolve(process.argv[1])) === realpathSync.native(fileURLToPath(url));
  } catch {
    return false;
  }
};

if (isDirectRun(import.meta.url)) {
  process.exitCode = run();
}
