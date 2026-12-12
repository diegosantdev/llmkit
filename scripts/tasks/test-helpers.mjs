// Shared fixtures for Task Guard / Surgical Recovery tests (not loaded by hooks or the CLI).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { taskPostToolUse, taskPreToolUse } from './engine.mjs';

export const scriptsDir = join(dirname(fileURLToPath(import.meta.url)), '..');
export const taskCli = join(scriptsDir, 'task.mjs');
export const hooksDir = join(scriptsDir, 'hooks');
// A clean environment without agent runtime markers, as a developer terminal would have.
export const devEnv = Object.fromEntries(
  Object.entries(process.env).filter(([k]) => !['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_THREAD_ID', 'CODEX_CI', 'CODEX_SANDBOX', 'LLMKIT_AGENT_SESSION', 'OPENCODE', 'LLMKIT_DIFF_STATE_DIR', 'LLMKIT_DIFF_SECRET'].includes(k)),
);
devEnv.LLMKIT_DIFF_GUARD = 'on';
devEnv.LLMKIT_GUARD = 'on';
devEnv.LLMKIT_SECRET_SCAN = 'on';

export const numbered = (n, prefix = 'line') => Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}\n`).join('');

const RETRY_SLEEP = new Int32Array(new SharedArrayBuffer(4));

export function removeDirSync(target, { retries = 30, delayMs = 200 } = {}) {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      rmSync(target, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!['EBUSY', 'EPERM', 'ENOTEMPTY'].includes(error?.code) || attempt === retries) {
        throw error;
      }
      Atomics.wait(RETRY_SLEEP, 0, 0, delayMs);
    }
  }
}

export function makeRepo(t, { files = {}, policy = {}, commit = true } = {}) {
  const base = realpathSync.native(tmpdir());
  const root = realpathSync.native(mkdtempSync(join(base, 'llmkit-task-')));
  t.after(() => {
    const part = relative(base, root);
    assert.ok(part && !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`));
    removeDirSync(root);
  });
  const write = (rel, content) => {
    const full = join(root, ...rel.split('/'));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  const read = (rel) => readFileSync(join(root, ...rel.split('/')), 'utf8');
  const readBytes = (rel) => readFileSync(join(root, ...rel.split('/')));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  const defaults = {
    'src/auth/login.ts': numbered(40, 'login'),
    'src/auth/session.ts': numbered(20, 'session'),
    'src/payments/checkout.ts': numbered(20, 'checkout'),
    'tests/auth.test.ts': numbered(10, 'test'),
    'README.md': '# fixture\n',
    ...files,
  };
  for (const [rel, content] of Object.entries(defaults)) {
    write(rel, content);
  }
  git('init', '-b', 'main');
  git('config', 'user.name', 'Test User');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');
  if (commit) {
    git('add', '.');
    git('commit', '-m', 'initial');
  }
  writePolicy(root, policy);
  return { root, write, read, readBytes, git };
}

export function writePolicy(root, policy = {}) {
  const full = {
    enabled: true,
    mode: 'warn',
    tasks: { enabled: true, ...(policy.tasks ?? {}) },
    recovery: { enabled: true, ...(policy.recovery ?? {}) },
    ...Object.fromEntries(Object.entries(policy).filter(([k]) => !['tasks', 'recovery'].includes(k))),
  };
  mkdirSync(join(root, '.llmkit'), { recursive: true });
  writeFileSync(join(root, '.llmkit', 'diff-guard.json'), JSON.stringify(full, null, 2) + '\n');
}

let eventCounter = 0;
// Simulates a supported edit tool: PreToolUse capture, the write itself, then PostToolUse attribution.
export function agentWrite(fx, rel, content, { tool = 'Edit', env = devEnv } = {}) {
  const hookEventId = `tool-${++eventCounter}`;
  const pre = taskPreToolUse(fx.root, { tool, paths: [rel], hookEventId }, { env });
  if (pre.decision === 'deny') {
    return pre;
  }
  if (content === null) {
    rmSync(join(fx.root, ...rel.split('/')));
  } else {
    fx.write(rel, content);
  }
  taskPostToolUse(fx.root, { tool, paths: [rel], hookEventId }, { env });
  return pre;
}

export function replaceLines(text, replacements) {
  const lines = text.split('\n');
  for (const [index, value] of Object.entries(replacements)) {
    lines[Number(index)] = value;
  }
  return lines.join('\n');
}

export function runCli(args, { env = devEnv, cwd } = {}) {
  const res = spawnSync(process.execPath, [taskCli, ...args], { encoding: 'utf8', env, cwd });
  let json = null;
  try {
    json = JSON.parse(res.stdout);
  } catch {
    // Text output.
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

export function runHook(script, payload, env = devEnv) {
  return spawnSync(process.execPath, [join(hooksDir, script)], { input: JSON.stringify(payload), encoding: 'utf8', env });
}
