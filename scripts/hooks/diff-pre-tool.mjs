#!/usr/bin/env node
// Claude Code PreToolUse hook for Write/Edit/MultiEdit: enforces Diff Guard scope and .llmkit protection.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluatePreWritePaths, extractWriteTargetPaths, readHookInput } from './diff-hook-common.mjs';

export function run(inputOverride = null, env = process.env) {
  let input = inputOverride;
  if (!input) {
    const parsed = readHookInput();
    if (!parsed.ok) {
      return 0;
    }
    input = parsed.input;
  }
  if (!['Write', 'Edit', 'MultiEdit'].includes(input?.tool_name)) {
    return 0;
  }
  const paths = extractWriteTargetPaths(input.tool_input);
  const res = evaluatePreWritePaths(input, paths, { env });
  if (!res.active || res.decision === 'allow') {
    return 0;
  }
  const summary = res.violations.map((v) => `[${v.code}] ${v.message}`).join('\n');
  if (res.decision === 'deny') {
    process.stderr.write(`llmkit Diff Guard blocked file write:\n${summary}\n`);
    return 2;
  }
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        additionalContext: `llmkit Diff Guard warning (${res.mode}):\n${summary}`,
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
