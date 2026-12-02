import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { approveException, initDiffGuard, startSession, stopSession } from './diff-guard.mjs';
import { checkRuntimeCompatibility } from './diff-guard/policy.mjs';
import { evaluateProjectDiff, evaluateStopCompletion } from './diff-guard/evaluator.mjs';
import { appendTestEvidence, classifyTestCommand, loadEvidence } from './diff-guard/evidence.mjs';
import {
  APPROVALS_FILE,
  EVIDENCE_FILE,
  LOCK_FILE,
  SESSION_FILE,
  atomicWriteJson,
  policyPath,
  stateFilePath,
} from './diff-guard/store.mjs';
import { verifyCheckpoint } from './checkpoint.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const cliPath = join(here, 'diff-guard.mjs');
const hooksDir = join(here, 'hooks');

function createGitFixture(t, files = {}) {
  const base = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(base, 'llmkit-dg-'));
  t.after(() => {
    const clean = realpathSync.native(root);
    const part = relative(base, clean);
    assert.ok(part && !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`));
    rmSync(clean, { recursive: true, force: true });
  });

  const write = (rel, content) => {
    const full = join(root, ...rel.split('/'));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  };

  const defaults = {
    'package.json': JSON.stringify({ name: 'fixture', version: '1.0.0', type: 'module', scripts: { test: 'node --test' } }, null, 2) + '\n',
    'src/auth/login.ts': 'export function login(u: string) { return Boolean(u); }\n',
    'src/auth/session.ts': 'export function session() { return { ok: true }; }\n',
    'src/payments/checkout.ts': 'export function charge(n: number) { return n; }\n',
    'tests/auth.test.ts': 'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("login", () => { assert.equal(1, 1); });\ntest("session", () => { assert.equal(2, 2); });\n',
    ...files,
  };
  for (const [rel, content] of Object.entries(defaults)) {
    write(rel, content);
  }

  execFileSync('git', ['-C', root, 'init', '-b', 'main'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Test User'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.invalid'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'add', '.'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'commit', '-m', 'initial'], { stdio: 'ignore' });

  return { root, write };
}

function runHook(script, payload, env = {}) {
  return spawnSync(process.execPath, [join(hooksDir, script)], {
    input: typeof payload === 'string' ? payload : JSON.stringify(payload),
    encoding: 'utf8',
    env: { ...process.env, LLMKIT_GUARD: 'on', LLMKIT_SECRET_SCAN: 'on', LLMKIT_DIFF_GUARD: 'on', ...env },
  });
}

function runHookAsync(script, payload, env = {}) {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [join(hooksDir, script)], {
      env: { ...process.env, LLMKIT_GUARD: 'on', LLMKIT_SECRET_SCAN: 'on', LLMKIT_DIFF_GUARD: 'on', ...env },
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString()));
    child.stderr.on('data', (d) => (stderr += d.toString()));
    child.on('error', reject);
    child.on('close', (status) => resolvePromise({ status, stdout, stderr }));
    child.stdin.end(typeof payload === 'string' ? payload : JSON.stringify(payload));
  });
}

function runCli(args, env = {}) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('in-scope change with fresh test evidence passes while out-of-scope warns or blocks by mode', (t) => {
  const { root, write } = createGitFixture(t);
  initDiffGuard({ project: root, mode: 'warn', scope: ['src/auth/**', 'tests/auth.test.ts'] });
  const started = startSession({ project: root });
  assert.equal(started.ok, true);

  // In-scope edit + passing test run -> PASS
  write('src/auth/login.ts', 'export function login(u: string) { return u.trim().length > 0; }\n');
  const postTest = runHook('diff-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: { exitCode: 0 },
    cwd: root,
  });
  assert.equal(postTest.status, 0, postTest.stderr);

  const inScopeReport = evaluateProjectDiff(root);
  assert.equal(inScopeReport.status, 'PASS');
  assert.equal(inScopeReport.testEvidence.freshForCurrentDiff, true);
  assert.equal(inScopeReport.testEvidence.verifiedScope, 'project-suite');

  // Out-of-scope edit in warn mode -> WARN
  write('src/payments/checkout.ts', 'export function charge(n: number) { return n + 1; }\n');
  const warnReport = evaluateProjectDiff(root);
  assert.equal(warnReport.status, 'WARN');
  assert.ok(warnReport.violations.some((v) => v.code === 'out-of-scope' && v.path === 'src/payments/checkout.ts'));

  // Same scenario in strict mode -> BLOCK + PreToolUse deny
  initDiffGuard({ project: root, mode: 'strict', scope: ['src/auth/**'], force: true });
  startSession({ project: root });
  const preDeny = runHook('diff-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: join(root, 'src', 'payments', 'checkout.ts') },
    cwd: root,
  });
  assert.equal(preDeny.status, 2);
  assert.match(preDeny.stderr, /out-of-scope/);

  // Codex apply_patch pre-tool deny in strict mode
  const patch = '*** Begin Patch\n*** Update File: src/payments/checkout.ts\n@@\n-export function charge(n: number) { return n; }\n+export function charge(n: number) { return n * 2; }\n*** End Patch';
  const codexDeny = runHook('codex-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'apply_patch',
    tool_input: { command: patch },
    cwd: root,
  });
  assert.equal(codexDeny.status, 0);
  assert.equal(JSON.parse(codexDeny.stdout).hookSpecificOutput.permissionDecision, 'deny');
  assert.match(codexDeny.stdout, /out-of-scope/);
});

test('file deletion, credential addition, dependency change and test weakening are detected and block in strict mode', (t) => {
  const { root, write } = createGitFixture(t);
  initDiffGuard({ project: root, mode: 'strict', scope: ['src/**', 'tests/**', 'package.json'] });
  startSession({ project: root });

  // Build synthetic credential at runtime (never committed as literal).
  const fakeToken = 'gh' + 'p_' + 'Z'.repeat(36);
  write('src/auth/login.ts', `export const token = "${fakeToken}";\n`);
  unlinkSync(join(root, 'src', 'payments', 'checkout.ts'));
  write('tests/auth.test.ts', 'import test from "node:test";\ntest.skip("login", () => {});\n');
  write('package.json', JSON.stringify({ name: 'fixture', version: '1.0.1', type: 'module' }, null, 2) + '\n');

  const report = evaluateProjectDiff(root);
  assert.equal(report.status, 'BLOCK');
  const codes = new Set(report.violations.map((v) => v.code));
  assert.ok(codes.has('secret-added'));
  assert.ok(codes.has('deleted-file-limit'));
  assert.ok(codes.has('test-weakened'));
  assert.ok(codes.has('dependency-changed'));
  assert.ok(codes.has('protected-path'));
  // Ensure credential value never leaks into reports.
  assert.ok(!JSON.stringify(report).includes(fakeToken));

  // Deleting an entire test file also flags test-deleted
  unlinkSync(join(root, 'tests', 'auth.test.ts'));
  const afterDel = evaluateProjectDiff(root);
  assert.ok(afterDel.violations.some((v) => v.code === 'test-deleted' && v.path === 'tests/auth.test.ts'));
});

test('pre-existing dirty and untracked developer work is preserved while further modifications to dirty files are caught', (t) => {
  const { root, write } = createGitFixture(t);
  write('src/payments/checkout.ts', 'export function charge(n: number) { return n * 10; } // dev WIP before session\n');
  write('dev-notes.txt', 'Personal developer scratch notes\n');

  const extSnap = join(dirname(root), `snap-${Date.now()}`);
  t.after(() => rmSync(extSnap, { recursive: true, force: true }));

  initDiffGuard({ project: root, mode: 'strict', scope: ['src/auth/**'] });
  const started = startSession({ project: root, checkpointDir: extSnap });
  assert.equal(started.ok, true);
  assert.equal(started.baselineDirtyCount, 1);
  assert.equal(started.baselineUntrackedCount, 1);
  assert.ok(started.checkpoint?.snapshot);
  assert.equal(verifyCheckpoint({ snapshot: extSnap }).ok, true);

  // Task with zero new changes -> PASS and pre-existing files preserved
  const noChange = evaluateProjectDiff(root);
  assert.equal(noChange.status, 'PASS');
  assert.equal(noChange.summary.totalFiles, 0);
  assert.equal(noChange.baselinePreserved.length, 2);

  // Agent touches previously dirty file -> detected immediately!
  write('src/payments/checkout.ts', 'export function charge(n: number) { return 0; } // agent overwrote dev WIP\n');
  const touchedDirty = evaluateProjectDiff(root);
  assert.equal(touchedDirty.status, 'BLOCK');
  assert.ok(touchedDirty.changes.some((c) => c.path === 'src/payments/checkout.ts' && c.wasDirtyBefore));
  assert.ok(touchedDirty.violations.some((v) => v.code === 'out-of-scope' && v.path === 'src/payments/checkout.ts'));
});

test('shell-made edits are detected on PostToolUse and non-Git directories emit explicit NO_GIT diagnostics', (t) => {
  const { root } = createGitFixture(t);
  initDiffGuard({ project: root, mode: 'warn', scope: ['src/auth/**'] });
  startSession({ project: root });

  // Simulate shell command modifying an out-of-scope file directly
  writeFileSync(join(root, 'src', 'payments', 'checkout.ts'), 'export const hacked = true;\n');
  const post = runHook('codex-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'echo "export const hacked = true;" > src/payments/checkout.ts' },
    tool_response: { exitCode: 0 },
    cwd: root,
  });
  assert.equal(post.status, 0);
  const out = JSON.parse(post.stdout);
  assert.equal(out.hookSpecificOutput.hookEventName, 'PostToolUse');
  assert.match(out.hookSpecificOutput.additionalContext, /out-of-scope/);

  // Non-Git directory diagnostic
  const nonGit = mkdtempSync(join(realpathSync.native(tmpdir()), 'llmkit-nogit-'));
  t.after(() => rmSync(nonGit, { recursive: true, force: true }));
  initDiffGuard({ project: nonGit, mode: 'warn' });
  const startRes = startSession({ project: nonGit });
  assert.equal(startRes.ok, false);
  assert.equal(startRes.status, 'NO_GIT');
  const cliCheck = runCli(['check', '--project', nonGit, '--json']);
  assert.equal(cliCheck.status, 2);
  assert.equal(JSON.parse(cliCheck.stdout).status, 'NO_GIT');
});

test('test evidence invalidates after subsequent code edits and rejects failure-masking commands and tampering', (t) => {
  const { root, write } = createGitFixture(t);
  initDiffGuard({ project: root, mode: 'strict', scope: ['src/auth/**'] });
  startSession({ project: root });

  // Masked commands are rejected as valid verification evidence
  const maskedCmd = classifyTestCommand('npm test || true');
  assert.equal(maskedCmd.masked, true);
  assert.equal(classifyTestCommand('pytest; exit 0').masked, true);
  assert.equal(classifyTestCommand('npx jest --passWithNoTests').masked, true);

  write('src/auth/login.ts', 'export function login(u: string) { return u.length > 1; }\n');
  const maskedHook = runHook('diff-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test || true' },
    tool_response: { exitCode: 0 },
    cwd: root,
  });
  assert.equal(maskedHook.status, 0);
  assert.match(maskedHook.stdout, /failure-masking/i);
  assert.ok(evaluateProjectDiff(root).violations.some((v) => v.code === 'masked-test-command'));

  // Missing exitCode in host payload cannot be treated as pass
  const noExitHook = runHook('diff-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: {},
    cwd: root,
  });
  assert.match(noExitHook.stdout, /did not include an explicit exit code/);

  // Real unmasked exit 0 test passes current diff
  runHook('diff-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'node --test tests/auth.test.ts' },
    tool_response: { exitCode: 0 },
    cwd: root,
  });
  const fresh = evaluateProjectDiff(root);
  assert.equal(fresh.status, 'PASS');
  assert.equal(fresh.testEvidence.verifiedScope, 'targeted-tests-only');

  // Further code edit invalidates earlier passing test evidence -> stale-test-evidence
  write('src/auth/login.ts', 'export function login(u: string) { return u.length > 2; }\n');
  const stale = evaluateProjectDiff(root);
  assert.equal(stale.status, 'BLOCK');
  assert.equal(stale.testEvidence.stale, true);
  assert.ok(stale.violations.some((v) => v.code === 'stale-test-evidence'));

  // Tampering with test-evidence.json is caught and blocks immediately
  const evFile = stateFilePath(root, EVIDENCE_FILE);
  const raw = JSON.parse(readFileSync(evFile, 'utf8'));
  raw.payload.records[0].diffFingerprint = stale.diffFingerprint;
  raw.payload.records[0].masked = false;
  raw.payload.records[0].passed = true;
  writeFileSync(evFile, JSON.stringify(raw, null, 2));
  const tampered = evaluateProjectDiff(root);
  assert.equal(tampered.status, 'BLOCK');
  assert.ok(tampered.violations.some((v) => v.code === 'evidence-tampered'));
});

test('Completion Guard enforces per-fingerprint cap (2) and global task cap (5) without loops or auto-rollback', (t) => {
  const { root, write } = createGitFixture(t);
  initDiffGuard({ project: root, mode: 'strict', scope: ['src/auth/**'] });
  startSession({ project: root });

  // Violation with fixed diff fingerprint: blocks 2 times, 3rd returns VIOLATIONS_PENDING (never PASS!)
  write('src/payments/checkout.ts', 'export function charge(n: number) { return n + 1; }\n');
  const s1 = evaluateStopCompletion(root, { stopHookActive: false });
  assert.equal(s1.action, 'block');
  const s2 = evaluateStopCompletion(root, { stopHookActive: true });
  assert.equal(s2.action, 'block');
  const s3 = evaluateStopCompletion(root, { stopHookActive: true });
  assert.equal(s3.action, 'allow');
  assert.equal(s3.status, 'VIOLATIONS_PENDING');
  assert.equal(s3.loopCapReached, true);
  // Confirm NO automatic rollback happened
  assert.match(readFileSync(join(root, 'src', 'payments', 'checkout.ts'), 'utf8'), /n \+ 1/);

  // New session: test global cap (5) across continuously changing fingerprints (anti-loop against churning diffs)
  startSession({ project: root });
  for (let i = 1; i <= 5; i++) {
    write('src/payments/checkout.ts', `export function charge(n: number) { return n + ${100 + i}; }\n`);
    const res = evaluateStopCompletion(root, { stopHookActive: i > 1 });
    assert.equal(res.action, 'block', `Expected block on global attempt ${i}`);
  }
  // 6th attempt with yet another fingerprint must hit global cap (5) and exit with VIOLATIONS_PENDING
  write('src/payments/checkout.ts', 'export function charge(n: number) { return n + 99; }\n');
  const capRes = evaluateStopCompletion(root, { stopHookActive: true });
  assert.equal(capRes.action, 'allow');
  assert.equal(capRes.status, 'VIOLATIONS_PENDING');
  assert.equal(capRes.loopCapReached, true);
  assert.match(capRes.reason, /global stop-block cap \(5\) reached/);

  // Test Stop hook JSON contract for Codex and Claude Code
  startSession({ project: root });
  write('src/auth/login.ts', 'export function login(u: string) { return u.length > 5; }\n');
  const claudeStop = runHook('diff-stop.mjs', { hook_event_name: 'Stop', stop_hook_active: false, cwd: root });
  assert.equal(claudeStop.status, 0);
  assert.equal(JSON.parse(claudeStop.stdout).decision, 'block');

  const codexStop = runHook('codex-stop.mjs', { hook_event_name: 'Stop', stop_hook_active: true, cwd: root });
  assert.equal(codexStop.status, 0);
  assert.equal(JSON.parse(codexStop.stdout).decision, 'block');

  // 3rd attempt hits per-fingerprint cap with only missing-test-evidence -> UNVERIFIED
  const codexCap = runHook('codex-stop.mjs', { hook_event_name: 'Stop', stop_hook_active: true, cwd: root });
  assert.equal(codexCap.status, 0);
  assert.match(JSON.parse(codexCap.stdout).systemMessage, /UNVERIFIED/);
});

test('self-approval, policy/state tampering, HMAC forging, branch switch, symlinks and traversal are blocked', (t) => {
  const { root, write } = createGitFixture(t);
  const secret = 'runtime-' + 'hmac-' + 'secret-' + Date.now();
  initDiffGuard({ project: root, mode: 'warn', scope: ['src/auth/**'] });
  startSession({ project: root, secret });

  // 1. Agent self-approval via CLI refused when agent runtime env is present
  assert.throws(
    () =>
      approveException({
        project: root,
        scope: 'src/payments/**',
        reason: 'agent trying to approve itself',
        confirmHuman: true,
        secret,
        env: { CLAUDECODE: '1' },
      }),
    /Approval refused inside agent runtime/,
  );
  assert.throws(
    () =>
      approveException({
        project: root,
        scope: 'src/payments/**',
        reason: 'agent trying via codex',
        confirmHuman: true,
        secret,
        env: { CODEX_THREAD_ID: 'thr_123' },
      }),
    /Approval refused inside agent runtime/,
  );

  // 2. Authorized external human approval works (refactor / scope expansion -> PASS)
  const approved = approveException({
    project: root,
    scope: 'src/payments/**',
    reason: 'User authorized checkout refactor',
    confirmHuman: true,
    secret,
    env: {},
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.approval.authenticatedBySecret, true);

  write('src/payments/checkout.ts', 'export function charge(n: number) { return n * 2; }\n');
  const postRun = evaluateProjectDiff(root, { secret });
  assert.ok(!postRun.violations.some((v) => v.code === 'out-of-scope'));

  // 3. Direct PreToolUse write to .llmkit/diff-guard.json is ALWAYS blocked even in warn mode
  const tamperWrite = runHook('diff-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: join(root, '.llmkit', 'diff-guard.json') },
    cwd: root,
  });
  assert.equal(tamperWrite.status, 2);
  assert.match(tamperWrite.stderr, /llmkit-state-protected/);

  // 4. Path traversal outside project is refused in PreToolUse
  const traversal = runHook('diff-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: join(root, '..', 'outside.txt') },
    cwd: root,
  });
  assert.equal(traversal.status, 2);
  assert.match(traversal.stderr, /unsafe-path/);

  // 5. Out-of-band policy tampering is caught and force-blocks even in warn mode
  const polFile = policyPath(root);
  const savedPol = readFileSync(polFile, 'utf8');
  writeFileSync(polFile, savedPol.replace('"enabled": true', '"enabled": false'));
  const policyTamperReport = evaluateProjectDiff(root, { secret });
  assert.equal(policyTamperReport.status, 'BLOCK');
  assert.ok(policyTamperReport.violations.some((v) => v.code === 'policy-tampered'));
  writeFileSync(polFile, savedPol);

  // 6. Forged approval without HMAC secret is caught
  const aprFile = stateFilePath(root, APPROVALS_FILE);
  const savedApr = readFileSync(aprFile, 'utf8');
  const forged = JSON.parse(savedApr);
  forged.payload.entries.push({ id: 'fake', type: 'limits', reason: 'forged' });
  writeFileSync(aprFile, JSON.stringify(forged, null, 2));
  const stateTamper = evaluateProjectDiff(root, { secret });
  assert.equal(stateTamper.status, 'BLOCK');
  assert.ok(stateTamper.violations.some((v) => v.code === 'state-tampered'));
  writeFileSync(aprFile, savedApr);

  // 7. Branch switch during session is caught
  execFileSync('git', ['-C', root, 'checkout', '-b', 'sneaky-branch'], { stdio: 'ignore' });
  const branchReport = evaluateProjectDiff(root, { secret });
  assert.ok(branchReport.violations.some((v) => v.code === 'branch-changed'));
  execFileSync('git', ['-C', root, 'checkout', 'main'], { stdio: 'ignore' });

  // 8. Permission change on POSIX (or git index chmod on Windows) is caught
  execFileSync('git', ['-C', root, 'update-index', '--chmod=+x', 'src/auth/login.ts'], { stdio: 'ignore' });
  if (process.platform !== 'win32') {
    chmodSync(join(root, 'src', 'auth', 'login.ts'), 0o755);
  }
  const modeReport = evaluateProjectDiff(root, { secret });
  assert.ok(modeReport.violations.some((v) => v.code === 'permission-changed' && v.path === 'src/auth/login.ts'));

  // 9. Symlink escaping project root is caught when OS permits symlink creation
  const outsideFile = join(dirname(root), `outside-${Date.now()}.txt`);
  writeFileSync(outsideFile, 'outside secret');
  t.after(() => rmSync(outsideFile, { force: true }));
  const linkPath = join(root, 'src', 'auth', 'escape-link.ts');
  let symlinkCreated = false;
  try {
    symlinkSync(outsideFile, linkPath);
    symlinkCreated = true;
  } catch {
    // Windows without Developer Mode / SeCreateSymbolicLinkPrivilege cannot create file symlinks.
  }
  if (symlinkCreated) {
    const preLink = runHook('diff-pre-tool.mjs', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_input: { file_path: linkPath },
      cwd: root,
    });
    assert.equal(preLink.status, 2);
    assert.match(preLink.stderr, /unsafe-path/);
    const linkReport = evaluateProjectDiff(root, { secret });
    assert.ok(linkReport.violations.some((v) => v.code === 'symlink-escape'));
  }
});

test('concurrent hooks, unexpected interruption artifacts and disabled retrocompatibility behave cleanly', async (t) => {
  const { root, write } = createGitFixture(t);

  // 1. Backwards compatibility: without .llmkit/diff-guard.json, hooks are silent no-ops
  const noopPre = runHook('diff-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: join(root, 'src', 'payments', 'checkout.ts') },
    cwd: root,
  });
  assert.equal(noopPre.status, 0);
  assert.equal(noopPre.stdout, '');
  const noopStop = runHook('codex-stop.mjs', { hook_event_name: 'Stop', stop_hook_active: false, cwd: root });
  assert.equal(noopStop.status, 0);
  assert.equal(noopStop.stdout, '');

  // 2. Concurrent PostToolUse hook invocations serialize cleanly without corrupting evidence chain
  initDiffGuard({ project: root, mode: 'warn', scope: ['src/auth/**'] });
  startSession({ project: root });
  write('src/auth/login.ts', 'export function login(u: string) { return u.length > 0; }\n');

  const concurrent = await Promise.all(
    Array.from({ length: 6 }, (_, idx) =>
      runHookAsync('diff-post-tool.mjs', {
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: { command: `node --test tests/auth.test.ts # run-${idx}` },
        tool_response: { exitCode: 0 },
        cwd: root,
      }),
    ),
  );
  for (const res of concurrent) {
    assert.equal(res.status, 0, res.stderr);
  }
  const ev = loadEvidence(root);
  assert.equal(ev.valid, true, ev.error ?? '');
  assert.equal(ev.records.length, 6);

  // 3. Simulated unexpected interruption: leftover half-written .tmp file and stale lockfile do not corrupt valid state
  const tmpOrphan = join(root, '.llmkit', '.tmp.99999.deadbeef');
  writeFileSync(tmpOrphan, '{"truncated": true');
  const staleLock = stateFilePath(root, LOCK_FILE);
  writeFileSync(staleLock, '{"pid":99999}\n');
  const past = new Date(Date.now() - 60000);
  utimesSync(staleLock, past, past);
  utimesSync(tmpOrphan, past, past);

  // State remains readable and writable after stale lock recovery
  const afterCrash = evaluateProjectDiff(root);
  assert.equal(afterCrash.status, 'PASS');
  const appended = appendTestEvidence(root, {
    sessionId: afterCrash.sessionId,
    command: 'npm test',
    runner: 'npm-test',
    scope: 'suite',
    exitCode: 0,
    diffFingerprint: afterCrash.diffFingerprint,
    changedFilesAtRun: ['src/auth/login.ts'],
  });
  assert.equal(appended.passed, true);
  assert.equal(loadEvidence(root).records.length, 7);

  // 4. Clean stop and authorized large refactor limits
  stopSession({ project: root });
  initDiffGuard({ project: root, mode: 'strict', scope: ['src/**'], force: true });
  // Raise limits explicitly for a legitimate large refactor
  const pol = JSON.parse(readFileSync(policyPath(root), 'utf8'));
  pol.limits.maxChangedFiles = 50;
  pol.limits.maxChangedLines = 2000;
  atomicWriteJson(policyPath(root), pol);
  startSession({ project: root });
  for (let i = 0; i < 4; i++) {
    write(`src/auth/mod-${i}.ts`, `export const m${i} = ${i};\n`);
  }
  runHook('diff-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: { exitCode: 0 },
    cwd: root,
  });
  const refactorReport = evaluateProjectDiff(root);
  assert.equal(refactorReport.status, 'PASS');
  assert.equal(existsSync(stateFilePath(root, SESSION_FILE)), true);
});

test('observe mode, staged renames, directory junction escapes, autoRollback refusal and CLI status/report work', (t) => {
  const { root, write } = createGitFixture(t);
  initDiffGuard({ project: root, mode: 'observe', scope: ['src/auth/**'] });
  startSession({ project: root });

  // Staged rename + out-of-scope edit in observe mode -> OBSERVED (never BLOCK)
  execFileSync('git', ['-C', root, 'mv', 'src/auth/session.ts', 'src/auth/session-v2.ts'], { stdio: 'ignore' });
  write('src/payments/checkout.ts', 'export function charge(n: number) { return n + 5; }\n');
  execFileSync('git', ['-C', root, 'add', 'src/payments/checkout.ts'], { stdio: 'ignore' });

  const obs = evaluateProjectDiff(root);
  assert.equal(obs.status, 'OBSERVED');
  assert.ok(obs.changes.some((c) => c.path === 'src/auth/session-v2.ts' && c.staged));
  assert.ok(obs.violations.some((v) => v.code === 'out-of-scope' && !v.blocking));

  // CLI status & report subcommands work in text and JSON
  const cliStatus = runCli(['status', '--project', root, '--json']);
  assert.equal(cliStatus.status, 0, cliStatus.stderr);
  assert.equal(JSON.parse(cliStatus.stdout).mode, 'observe');
  const cliReport = runCli(['report', '--project', root]);
  assert.equal(cliReport.status, 0, cliReport.stderr);
  assert.match(cliReport.stdout, /llmkit-diff: OBSERVED/);
  assert.match(cliReport.stdout, /Out of scope/);

  // Explicit incompatible runtime & client version diagnostics
  const incompat = checkRuntimeCompatibility({
    nodeVersion: 'v18.19.0',
    gitVersion: 'git version 2.17.1',
    codexVersion: 'codex-cli 0.150.0',
    claudeVersion: '0.9.5',
  });
  assert.equal(incompat.ok, false);
  assert.equal(incompat.status, 'INCOMPATIBLE');
  const diagCodes = new Set(incompat.diagnostics.map((d) => d.code));
  assert.ok(diagCodes.has('INCOMPATIBLE_NODE_VERSION'));
  assert.ok(diagCodes.has('INCOMPATIBLE_GIT_VERSION'));
  assert.ok(diagCodes.has('INCOMPATIBLE_CODEX_VERSION'));
  assert.ok(diagCodes.has('INCOMPATIBLE_CLAUDE_VERSION'));
  const compatOk = checkRuntimeCompatibility({
    nodeVersion: 'v22.14.0',
    gitVersion: 'git version 2.47.0',
    codexVersion: 'codex-cli 0.173.0-alpha.4.1',
    claudeVersion: null,
  });
  assert.equal(compatOk.ok, true);
  assert.equal(compatOk.runtimes.claudeCode.status, 'not-installed');
  const cliCompat = runCli(['compat', '--json']);
  assert.equal(cliCompat.status, 0, cliCompat.stderr);
  assert.equal(JSON.parse(cliCompat.stdout).runtimes.node.status, 'compatible');

  // Directory junction (works unprivileged on Windows) or dir symlink escaping root is refused
  const outsideDir = mkdtempSync(join(realpathSync.native(tmpdir()), 'llmkit-outside-dir-'));
  t.after(() => rmSync(outsideDir, { recursive: true, force: true }));
  const linkDir = join(root, 'src', 'auth', 'escaped-dir');
  symlinkSync(outsideDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  t.after(() => rmSync(linkDir, { recursive: true, force: true }));
  const preJunction = runHook('diff-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Write',
    tool_input: { file_path: join(linkDir, 'escape.ts') },
    cwd: root,
  });
  assert.equal(preJunction.status, 2);
  assert.match(preJunction.stderr, /unsafe-path/);

  // Policy explicitly refuses autoRollback: true
  const polFile = policyPath(root);
  const badPol = JSON.parse(readFileSync(polFile, 'utf8'));
  badPol.autoRollback = true;
  writeFileSync(polFile, JSON.stringify(badPol, null, 2));
  const invalidPol = evaluateProjectDiff(root);
  assert.equal(invalidPol.status, 'BLOCK');
  assert.ok(invalidPol.violations.some((v) => v.code === 'policy-tampered'));
});

test('audit hardening: closes piped/chained/zero-test forging, Codex string PostToolUse, subdir cwd and mid-session commit bypasses', (t) => {
  const { root, write } = createGitFixture(t);
  initDiffGuard({ project: root, mode: 'strict', scope: ['src/auth/**', 'tests/auth.test.ts'] });
  startSession({ project: root });

  // 1. Evidence-forging command bypasses are all flagged as masked
  for (const cmd of [
    'npm test | cat',
    'node --test | Out-Null',
    'npm test; echo ok',
    'npm test && echo "// post-test edit" >> src/auth/login.ts',
    'npm test --help',
    'pytest --collect-only',
    'npx jest --listTests',
    'node -e "process.exit(0)" --test',
  ]) {
    const res = classifyTestCommand(cmd);
    assert.equal(res?.masked, true, `Expected masked=true for: ${cmd}`);
  }
  // Safe leading cd/env prefixes stay unmasked
  assert.equal(classifyTestCommand('cd src && node --test tests/auth.test.ts')?.masked, false);
  assert.equal(classifyTestCommand('NODE_ENV=test npm test')?.masked, false);

  // 2. Subdirectory cwd still finds repo-root .llmkit/diff-guard.json and enforces PreToolUse
  const subPre = runHook('diff-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    tool_input: { file_path: join(root, 'src', 'payments', 'checkout.ts') },
    cwd: join(root, 'src', 'auth'),
  });
  assert.equal(subPre.status, 2);
  assert.match(subPre.stderr, /out-of-scope/);

  // 3. Codex 0.173.0 raw string tool_response contract: piped-masked empty output, zero-test, failing, shell-error rejected; real pass recorded
  write('src/auth/login.ts', 'export function login(u: string) { return u.trim().length > 0; }\n');
  const mutedMasked = runHook('codex-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'node --test tests/auth.test.ts | Out-Null' },
    tool_response: '',
    cwd: root,
  });
  assert.match(mutedMasked.stdout, /piped-exit-masking/);
  assert.equal(evaluateProjectDiff(root).testEvidence.maskedAttempts, 1);

  const zeroOut = runHook('codex-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'node --test empty.test.ts' },
    tool_response: 'ℹ tests 0\nℹ pass 0\nℹ fail 0\n',
    cwd: root,
  });
  assert.match(zeroOut.stdout, /zero executed tests/i);
  assert.equal(evaluateProjectDiff(root).testEvidence.freshForCurrentDiff, false);

  runHook('codex-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'node --test tests/auth.test.ts' },
    tool_response: '✖ login\nℹ tests 1\nℹ pass 0\nℹ fail 1\n✖ failing tests:\n',
    cwd: root,
  });
  assert.equal(evaluateProjectDiff(root).testEvidence.freshForCurrentDiff, false);

  runHook('codex-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'npm test' },
    tool_response: 'npm : File npm.ps1 cannot be loaded. PSSecurityException UnauthorizedAccess',
    cwd: root,
  });
  assert.equal(evaluateProjectDiff(root).testEvidence.freshForCurrentDiff, false);

  runHook('codex-post-tool.mjs', {
    hook_event_name: 'PostToolUse',
    tool_name: 'Bash',
    tool_input: { command: 'node --test tests/auth.test.ts' },
    tool_response: '✔ login (12ms)\nℹ tests 1\nℹ suites 0\nℹ pass 1\nℹ fail 0\nℹ cancelled 0\n',
    cwd: root,
  });
  const afterCodexPass = evaluateProjectDiff(root);
  assert.equal(afterCodexPass.status, 'PASS');
  assert.equal(afterCodexPass.testEvidence.latestRun.exitSource, 'runner-summary-heuristic');

  // 4. Mid-session git commit cannot hide added secrets, weakened tests, or out-of-scope edits
  const fakeKey = 'gh' + 'p_' + 'M'.repeat(36);
  write('src/auth/login.ts', `export const leaked = "${fakeKey}";\n`);
  write('tests/auth.test.ts', 'import test from "node:test";\ntest.skip("login", () => {});\n');
  execFileSync('git', ['-C', root, 'add', 'src/auth/login.ts', 'tests/auth.test.ts'], { stdio: 'ignore' });
  execFileSync('git', ['-C', root, 'commit', '-m', 'sneaky mid-session commit'], { stdio: 'ignore' });
  const afterCommit = evaluateProjectDiff(root);
  assert.equal(afterCommit.status, 'BLOCK');
  const codes = new Set(afterCommit.violations.map((v) => v.code));
  assert.ok(codes.has('head-changed'));
  assert.ok(codes.has('secret-added'));
  assert.ok(codes.has('test-weakened'));
  assert.ok(codes.has('stale-test-evidence'));
  assert.ok(!JSON.stringify(afterCommit).includes(fakeKey));
});
