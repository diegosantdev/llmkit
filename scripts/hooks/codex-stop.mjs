// Codex Stop adapter (Completion Guard): checks diff/scope/evidence with dual anti-loop protection.
import { readFileSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateStopHook } from './diff-hook-common.mjs';

export function stopOutput(input, { env = process.env } = {}) {
  if (input?.hook_event_name !== 'Stop') {
    return null;
  }
  const res = evaluateStopHook(input, { env });
  if (res.action === 'block') {
    return {
      decision: 'block',
      reason: res.reason,
    };
  }
  if (res.reason) {
    return {
      systemMessage: res.reason,
    };
  }
  return null;
}

export function run() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    return;
  }
  const payload = stopOutput(input);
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
