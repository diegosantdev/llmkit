#!/usr/bin/env node
// Claude Code Stop hook (Completion Guard): checks diff/scope/evidence with dual anti-loop protection.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateStopHook, readHookInput } from './diff-hook-common.mjs';

export function run(inputOverride = null, env = process.env) {
  let input = inputOverride;
  if (!input) {
    const parsed = readHookInput();
    if (!parsed.ok) {
      return 0;
    }
    input = parsed.input;
  }
  if (input?.hook_event_name && input.hook_event_name !== 'Stop') {
    return 0;
  }
  const res = evaluateStopHook(input, { env });
  if (res.action === 'block') {
    process.stdout.write(
      JSON.stringify({
        decision: 'block',
        reason: res.reason,
      }) + '\n',
    );
    return 0;
  }
  if (res.reason) {
    process.stdout.write(
      JSON.stringify({
        systemMessage: res.reason,
      }) + '\n',
    );
  }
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
