// Codex PostToolUse adapter: records test evidence and inspects post-tool Git diffs.
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluatePostToolAction } from './diff-hook-common.mjs';

export function postToolOutput(input, { env = process.env } = {}) {
  if (input?.hook_event_name !== 'PostToolUse') {
    return null;
  }
  if (!['Bash', 'apply_patch'].includes(input.tool_name)) {
    return null;
  }
  const res = evaluatePostToolAction(input, { env });
  if (!res.active || !res.context) {
    return null;
  }
  return {
    hookSpecificOutput: {
      hookEventName: 'PostToolUse',
      additionalContext: res.context,
    },
  };
}

export function run() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  const payload = postToolOutput(input);
  if (payload) {
    process.stdout.write(JSON.stringify(payload) + '\n');
  }
}

const isDirectRun = (url) => {
  try {
    return Boolean(process.argv[1]) && realpathSync.native(resolve(process.argv[1])) === realpathSync.native(fileURLToPath(url));
  } catch {
    return false;
  }
};

if (isDirectRun(import.meta.url)) {
  run();
}
