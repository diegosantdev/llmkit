import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { validatePolicy } from './diff-guard/policy.mjs';
import { evaluateProjectDiff, evaluateStopCompletion } from './diff-guard/evaluator.mjs';
import { createCheckpoint, recoverCheckpoint, verifyCheckpoint } from './checkpoint.mjs';
import {
  TaskError,
  buildTaskReport,
  computeLiveDelta,
  finishTask,
  getActiveTask,
  loadTaskDelta,
  loadTaskGuard,
  recordVerification,
  runVerification,
  startTask,
  taskPreToolUse,
} from './tasks/engine.mjs';
import { buildTextDelta, diffLines, splitLines } from './tasks/textdiff.mjs';
import { loadTask } from './tasks/store.mjs';
import { agentWrite, devEnv, makeRepo, numbered, removeDirSync, replaceLines, runCli, runHook, scriptsDir, taskCli } from './tasks/test-helpers.mjs';

const env = devEnv;
const guardOf = (fx) => loadTaskGuard(fx.root, { env });
const evidence = (fx, extra = {}) =>
  recordVerification(fx.root, { category: 'test', command: 'npm test', runner: 'npm-test', exitCode: 0, source: 'NATIVE_EXIT_CODE', passed: true, ...extra }, { env });

// Diff engine

test('line diff is deterministic, byte-exact and keeps CRLF terminators', () => {
  const a = splitLines('a\r\nb\r\nc\r\nd\r\n');
  const b = splitLines('a\r\nB\r\nc\r\nd\r\ne');
  const first = diffLines(a, b);
  const second = diffLines(a, b);
  assert.deepEqual(first, second);
  assert.equal(first.hunks.length, 2);
  assert.deepEqual(first.hunks[0].oldLines, ['b\r\n']);
  assert.deepEqual(first.hunks[1].newLines, ['e']);
  const delta = buildTextDelta({ taskId: 't', path: 'p', baseBytes: Buffer.from('x\n'), endBytes: Buffer.from([0, 1, 2]) });
  assert.equal(delta.textual, false);
  assert.match(delta.reason, /binary/);
  const utf16 = buildTextDelta({ taskId: 't', path: 'p', baseBytes: Buffer.from([0xff, 0xfe, 0x61, 0]), endBytes: Buffer.from('a') });
  assert.match(utf16.reason, /unsupported text encoding/);
});

test('hunk identifiers depend on content and task identity, not on line numbers alone', () => {
  const base = Buffer.from(numbered(20));
  const end = Buffer.from(replaceLines(numbered(20), { 4: 'changed' }));
  const one = buildTextDelta({ taskId: 'task-001', path: 'a.ts', baseBytes: base, endBytes: end, baseSha: 'b', endSha: 'e' });
  const again = buildTextDelta({ taskId: 'task-001', path: 'a.ts', baseBytes: base, endBytes: end, baseSha: 'b', endSha: 'e' });
  const otherTask = buildTextDelta({ taskId: 'task-002', path: 'a.ts', baseBytes: base, endBytes: end, baseSha: 'b', endSha: 'e' });
  assert.equal(one.hunks[0].id, again.hunks[0].id);
  assert.notEqual(one.hunks[0].id, otherTask.hunks[0].id);
});

// Configuration and compatibility

test('v0.3.0 policies stay valid without migration and task features stay disabled by default', () => {
  const legacy = validatePolicy({ enabled: true, mode: 'warn', scope: { include: ['src/**'] } });
  assert.equal(legacy.tasks.enabled, false);
  assert.equal(legacy.recovery.enabled, false);
  assert.equal(legacy.autoRollback, false);
  for (const unsafe of [
    { recovery: { enabled: true } },
    { enabled: false, tasks: { enabled: true } },
    { tasks: { enabled: true }, recovery: { enabled: true, allowAutomaticRollback: true } },
    { tasks: { enabled: true }, recovery: { enabled: true, conflictPolicy: 'overwrite' } },
    { tasks: { enabled: true }, recovery: { enabled: true, previewRequired: false } },
    { tasks: { enabled: true, allowConcurrentTasksPerWorktree: true } },
    { tasks: { enabled: true, requireExplicitBoundary: false } },
    { tasks: { enabled: true }, recovery: { enabled: true, granularity: ['operation'] } },
    { verification: { requireBuild: true } },
    { tasks: { enabled: true, defaultProfile: 'huge' } },
    { tasks: { enabled: true, surprise: 1 } },
  ]) {
    assert.throws(() => validatePolicy(unsafe), Error, JSON.stringify(unsafe));
  }
});

test('disabled Task Guard preserves v0.3.0 hook behavior and creates no task state', (t) => {
  const fx = makeRepo(t, { policy: { tasks: { enabled: false }, recovery: { enabled: false } } });
  const pre = taskPreToolUse(fx.root, { tool: 'Edit', paths: ['src/auth/login.ts'] }, { env });
  assert.equal(pre.active, false);
  assert.equal(existsSync(join(fx.root, '.llmkit', 'tasks')), false);
  const report = evaluateProjectDiff(fx.root, { externalStateDir: null, secret: null });
  assert.equal(report.task, null);
  const res = runCli(['status', '--project', fx.root, '--json']);
  assert.equal(res.status, 0);
  assert.equal(res.json.active, false);
});

test('legacy manual checkpoints still create, verify and recover', (t) => {
  const fx = makeRepo(t);
  const outer = realpathSync.native(mkdtempSync(join(tmpdir(), 'llmkit-legacy-')));
  t.after(() => removeDirSync(outer));
  const created = createCheckpoint({ project: fx.root, snapshot: join(outer, 'snap'), files: ['src/auth/login.ts'] });
  assert.equal(verifyCheckpoint({ snapshot: created.snapshot }).ok, true);
  const recovered = recoverCheckpoint({ snapshot: created.snapshot, output: join(outer, 'out') });
  assert.equal(readFileSync(join(recovered.output, 'src', 'auth', 'login.ts'), 'utf8'), fx.read('src/auth/login.ts'));
});

test('toolkit keeps 21 skills and adds no package dependencies', () => {
  const root = join(scriptsDir, '..');
  const skills = readdirSync(join(root, 'skills'), { withFileTypes: true }).filter((d) => d.isDirectory());
  assert.equal(skills.length, 21);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) {
    assert.equal(pkg[field], undefined, `${field} must stay absent`);
  }
  assert.equal(pkg.bin['llmkit-task'], 'scripts/task.mjs');
});

// Task isolation

test('multiple tasks in one session keep independent baselines and immutable historical deltas', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Task A', scope: ['src/auth/**'], env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 4: 'task A edit' }));
  finishTask(fx.root, { env });
  const guard = guardOf(fx);
  const deltaA = loadTaskDelta(guard, loadTask(guard.store, 'task-001'));

  startTask(fx.root, { name: 'Task B', scope: ['src/auth/**'], env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 30: 'task B edit' }));
  finishTask(fx.root, { env });

  const taskA = loadTask(guard.store, 'task-001');
  const taskB = loadTask(guard.store, 'task-002');
  assert.notEqual(taskA.files['src/auth/login.ts'].baseline.sha256, taskB.files['src/auth/login.ts'].baseline.sha256);
  assert.equal(taskA.files['src/auth/login.ts'].baseline.provenance, 'TASK_START_VERIFIED');
  const deltaAAfter = loadTaskDelta(guard, taskA);
  assert.deepEqual(deltaAAfter, deltaA, 'Task A historical delta must not be recomputed from the working tree');
  assert.equal(deltaAAfter.files[0].hunks.length, 1);
  assert.match(deltaAAfter.files[0].hunks[0].postimage[0], /task A edit/);
  const deltaB = loadTaskDelta(guard, taskB);
  assert.equal(deltaB.files[0].hunks.length, 1);
  assert.match(deltaB.files[0].hunks[0].postimage[0], /task B edit/);
});

test('only one writable task per worktree, including concurrent creation attempts', async (t) => {
  const fx = makeRepo(t);
  const spawnStart = (name) =>
    new Promise((resolveP) => {
      const child = spawn(process.execPath, [taskCli, 'start', '--project', fx.root, '--name', name, '--json'], { env });
      let stdout = '';
      child.stdout.on('data', (d) => (stdout += d));
      child.on('close', (code) => resolveP({ code, stdout }));
    });
  const results = await Promise.all([spawnStart('first task'), spawnStart('second task'), spawnStart('third task')]);
  assert.equal(results.filter((r) => r.code === 0).length, 1, JSON.stringify(results));
  assert.ok(results.filter((r) => r.code !== 0).every((r) => r.code === 3 || r.code === 6), JSON.stringify(results.map((r) => r.code)));
  assert.throws(() => startTask(fx.root, { name: 'another', env }), (e) => e instanceof TaskError && e.code === 'TASK_ALREADY_ACTIVE');
});

test('independent Git worktrees have independent active tasks', (t) => {
  const fx = makeRepo(t);
  const wt = realpathSync.native(mkdtempSync(join(tmpdir(), 'llmkit-wt-')));
  rmSync(wt, { recursive: true, force: true });
  fx.git('worktree', 'add', '-b', 'feature', wt);
  t.after(() => {
    try {
      fx.git('worktree', 'remove', '--force', wt);
    } catch {
      removeDirSync(wt);
    }
  });
  writeFileSync(join(fx.root, '.llmkit', 'diff-guard.json'), readFileSync(join(fx.root, '.llmkit', 'diff-guard.json')));
  execFileSync(process.execPath, ['-e', `require('fs').mkdirSync(${JSON.stringify(join(wt, '.llmkit'))},{recursive:true});require('fs').copyFileSync(${JSON.stringify(join(fx.root, '.llmkit', 'diff-guard.json'))},${JSON.stringify(join(wt, '.llmkit', 'diff-guard.json'))})`]);
  const a = startTask(fx.root, { name: 'main worktree task', env });
  const b = startTask(wt, { name: 'feature worktree task', env });
  assert.equal(a.taskId, 'task-001');
  assert.equal(b.taskId, 'task-001');
  assert.equal(b.branch, 'feature');
  assert.equal(getActiveTask(guardOf({ root: wt })).name, 'feature worktree task');
});

// Task diff, attribution and budgets

test('task diff separates agent edits, pre-existing developer work and unattributed changes', (t) => {
  const fx = makeRepo(t);
  fx.write('src/auth/session.ts', replaceLines(fx.read('src/auth/session.ts'), { 1: 'developer WIP' }));
  fx.write('notes.txt', 'developer scratch\n');
  startTask(fx.root, { name: 'Fix login', scope: ['src/auth/**'], env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 2: 'fix token validation' }));
  fx.write('src/payments/checkout.ts', 'external editor change\n');
  const guard = guardOf(fx);
  const delta = computeLiveDelta(guard, getActiveTask(guard));
  const byPath = Object.fromEntries(delta.files.map((e) => [e.path, e]));
  assert.equal(byPath['src/auth/login.ts'].attribution, 'OBSERVED_AGENT_OPERATION');
  assert.equal(byPath['src/payments/checkout.ts'].attribution, 'EXTERNAL_OR_UNATTRIBUTED');
  assert.equal(byPath['src/payments/checkout.ts'].coverage, 'UNAVAILABLE');
  assert.equal(byPath['src/auth/session.ts'], undefined, 'untouched pre-existing work is not part of the task');
  assert.equal(byPath['notes.txt'], undefined);
  assert.equal(delta.summary.attributedFiles, 1);
  assert.deepEqual(delta.summary.unattributedFiles, ['src/payments/checkout.ts']);
  assert.deepEqual(delta.summary.outsideScope, [], 'unattributed changes are not claimed as agent scope violations');
  assert.equal(delta.summary.coverage, 'PARTIAL');

  const json = runCli(['diff', 'task-001', '--project', fx.root, '--json', '--stat']);
  assert.equal(json.status, 0);
  assert.equal(json.json.summary.filesChanged, 2);
  const text = runCli(['diff', '--project', fx.root, '--file', './src/auth/login.ts']);
  assert.match(text.stdout, /\+fix token validation/);
});

test('micro budget and task scope are enforced before writes in strict mode and reported in warn mode', (t) => {
  const fx = makeRepo(t, { policy: { mode: 'strict' } });
  startTask(fx.root, { name: 'One-line fix', profile: 'micro', scope: ['src/auth/**'], env });
  const denied = agentWrite(fx, 'src/payments/checkout.ts', 'refactor\n');
  assert.equal(denied.decision, 'deny');
  assert.equal(denied.violations[0].code, 'task-out-of-scope');
  assert.equal(fx.read('src/payments/checkout.ts'), numbered(20, 'checkout'), 'denied write never happened');
  for (let i = 0; i < 5; i++) {
    assert.notEqual(agentWrite(fx, `src/auth/f${i}.ts`, `export const v${i} = ${i};\n`).decision, 'deny');
  }
  const sixth = agentWrite(fx, 'src/auth/f5.ts', 'x\n');
  assert.equal(sixth.decision, 'deny');
  assert.equal(sixth.violations[0].code, 'task-budget-files');
});

test('cumulative activity is tracked separately from the net task delta', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Churn', env });
  const original = fx.read('src/auth/login.ts');
  agentWrite(fx, 'src/auth/login.ts', original + 'temp\n');
  agentWrite(fx, 'src/auth/login.ts', original);
  const report = buildTaskReport(fx.root, { env });
  assert.equal(report.summary.filesChanged, 0);
  assert.equal(report.activity.supportedOperations, 2);
  assert.equal(report.activity.observedMutations, 2);
});

test('scope expansion is requested by the agent but only approved by the developer with a bound token', (t) => {
  const fx = makeRepo(t, { policy: { mode: 'strict' } });
  startTask(fx.root, { name: 'Fix login', scope: ['src/auth/**'], env });
  const req = runCli(['scope', 'request', '--project', fx.root, '--path', 'src/payments/**', '--reason', 'shared validation helper', '--json']);
  assert.equal(req.status, 0);
  assert.equal(runCli(['scope', 'request', '--project', fx.root, '--max-files', 'abc', '--reason', 'bad int']).status, 2);
  assert.equal(runCli(['scope', 'request', '--project', fx.root, '--max-lines', '-5', '--reason', 'neg int']).status, 2);
  const id = req.json.request.id;
  const token = req.json.approvalCommand.split('--confirm ')[1];
  const agent = runCli(['scope', 'approve', id, '--project', fx.root, '--confirm', token], { env: { ...env, CLAUDECODE: '1' } });
  assert.equal(agent.status, 1);
  assert.match(agent.stderr, /agent runtime/);
  assert.equal(runCli(['scope', 'approve', id, '--project', fx.root, '--confirm', 'wrongtoken00']).status, 1);
  assert.equal(agentWrite(fx, 'src/payments/checkout.ts', 'x\n').decision, 'deny');
  const ok = runCli(['scope', 'approve', id, '--project', fx.root, '--confirm', token]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.notEqual(agentWrite(fx, 'src/payments/checkout.ts', 'x\n').decision, 'deny');
});

// Verification Gate

test('native verification evidence is bound to the task fingerprint and becomes stale after code changes', (t) => {
  const fx = makeRepo(t, {
    files: { 'tests/ok.test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n" },
    policy: { verification: { commands: { test: 'node --test tests/ok.test.mjs' } } },
  });
  startTask(fx.root, { name: 'Verify', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 3: 'fix' }));
  const run = runVerification(fx.root, { env });
  assert.equal(run.ok, true, JSON.stringify(run));
  let report = buildTaskReport(fx.root, { env });
  assert.equal(report.verification.test.status, 'PASSED');
  assert.equal(report.verification.test.latest.source, 'NATIVE_EXIT_CODE');
  assert.equal(report.completionStatus, 'VERIFIED_FOR_CONFIGURED_CHECKS');
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 5: 'another edit' }));
  report = buildTaskReport(fx.root, { env });
  assert.equal(report.verification.test.status, 'TEST_EVIDENCE_STALE');
  assert.equal(report.completionStatus, 'UNVERIFIED');
  assert.ok(report.findings.some((f) => f.code === 'task-stale-test-evidence'));
});

test('verification rejects masking, zero tests, missing exit codes and heuristic upgrades', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Evidence', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 3: 'fix' }));
  const base = { tool_name: 'Bash', hook_event_name: 'PostToolUse', cwd: fx.root };
  runHook('diff-post-tool.mjs', { ...base, tool_input: { command: 'npm test || true' }, tool_response: { exitCode: 0, stdout: 'tests 3\npass 3\nfail 0' } });
  assert.equal(buildTaskReport(fx.root, { env }).verification.test.status, 'MASKED_REJECTED');
  runHook('diff-post-tool.mjs', { ...base, tool_input: { command: 'npm test' }, tool_response: { stdout: 'tests 0\npass 0\nfail 0' } });
  assert.notEqual(buildTaskReport(fx.root, { env }).verification.test.status, 'PASSED');
  runHook('diff-post-tool.mjs', { ...base, tool_input: { command: 'npm test' }, tool_response: { stdout: 'something happened' } });
  let report = buildTaskReport(fx.root, { env });
  assert.equal(report.verification.test.status, 'EXIT_CODE_UNAVAILABLE');
  assert.ok(report.findings.some((f) => f.code === 'task-missing-test-evidence'));
  runHook('diff-post-tool.mjs', { ...base, tool_input: { command: 'npm test' }, tool_response: { stdout: 'tests 3\npass 3\nfail 0' } });
  report = buildTaskReport(fx.root, { env });
  assert.equal(report.verification.test.status, 'PASSED');
  assert.equal(report.verification.test.latest.source, 'RUNNER_SUMMARY_HEURISTIC', 'heuristic evidence is never upgraded');
  runHook('diff-post-tool.mjs', { ...base, tool_input: { command: 'npm test' }, tool_response: { exitCode: 0, stdout: 'tests 3\npass 3\nfail 0' } });
  assert.equal(buildTaskReport(fx.root, { env }).verification.test.latest.source, 'NATIVE_EXIT_CODE');
});

test('passing tests do not hide scope violations; a build alone is not test evidence; docs-only tasks need no tests', (t) => {
  const fx = makeRepo(t, { policy: { verification: { commands: { build: 'node -e "process.exit(0)"' } } } });
  startTask(fx.root, { name: 'Scoped', scope: ['src/auth/**'], env });
  agentWrite(fx, 'src/payments/checkout.ts', 'out of scope\n');
  evidence(fx);
  let report = buildTaskReport(fx.root, { env });
  assert.equal(report.verification.test.status, 'PASSED');
  assert.equal(report.completionStatus, 'VIOLATIONS_PENDING');
  finishTask(fx.root, { env });

  startTask(fx.root, { name: 'Build only', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 1: 'x' }));
  runVerification(fx.root, { categories: ['build'], env });
  report = buildTaskReport(fx.root, { env });
  assert.equal(report.verification.build.status, 'PASSED');
  assert.equal(report.completionStatus, 'UNVERIFIED');
  finishTask(fx.root, { env });

  startTask(fx.root, { name: 'Docs only', env });
  agentWrite(fx, 'README.md', '# fixture\n\nMore docs.\n');
  report = buildTaskReport(fx.root, { env });
  assert.equal(report.summary.hasCodeChanges, false);
  assert.equal(report.completionStatus, 'VERIFIED_FOR_CONFIGURED_CHECKS');
});

test('interrupted verification never counts as passing evidence', (t) => {
  const cmd = 'node -e "process.chdir(require(\'node:os\').tmpdir()); setTimeout(() => {}, 1500)"';
  const fx = makeRepo(t, { policy: { verification: { commands: { test: cmd } } } });
  startTask(fx.root, { name: 'Timeout', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 1: 'x' }));
  const res = runVerification(fx.root, { env, timeoutMs: 400 });
  assert.equal(res.ok, false);
  assert.equal(res.results[0].exitCode, null);
  assert.equal(buildTaskReport(fx.root, { env }).verification.test.status, 'EXIT_CODE_UNAVAILABLE');
});

test('Completion Guard keeps bounded anti-loop caps for tasks without a Diff Guard session and never reports PASS', (t) => {
  const fx = makeRepo(t, { policy: { mode: 'strict', completion: { maxStopBlocksPerFingerprint: 2, maxTotalStopBlocks: 3 } } });
  startTask(fx.root, { name: 'Premature completion', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 1: 'x' }));
  const statuses = [];
  for (let i = 0; i < 4; i++) {
    statuses.push(evaluateStopCompletion(fx.root, { externalStateDir: null, secret: null }));
  }
  assert.deepEqual(statuses.map((s) => s.action), ['block', 'block', 'allow', 'allow']);
  assert.ok(statuses.every((s) => s.status !== 'PASS'));
  assert.equal(statuses[2].status, 'UNVERIFIED');
  assert.ok(statuses[0].reason.includes('task-missing-test-evidence'));
});

test('hooks intercept premature completion, accept fresh evidence, then mark it stale after a hunk recovery', async (t) => {
  const { buildUndoPlan, applyRecoveryPlan } = await import('./tasks/recovery.mjs');
  const fx = makeRepo(t, { policy: { mode: 'strict' } });
  startTask(fx.root, { name: 'Auth verification flow', env });
  const writePayload = (id, content) => ({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_use_id: id, cwd: fx.root, tool_input: { file_path: join(fx.root, 'src', 'auth', 'login.ts'), content } });
  const next = replaceLines(fx.read('src/auth/login.ts'), { 2: 'first fix', 30: 'second fix' });
  assert.equal(runHook('diff-pre-tool.mjs', writePayload('w1', next)).status, 0);
  fx.write('src/auth/login.ts', next);
  runHook('diff-post-tool.mjs', { ...writePayload('w1', next), hook_event_name: 'PostToolUse' });
  const stop1 = JSON.parse(runHook('diff-stop.mjs', { hook_event_name: 'Stop', cwd: fx.root }).stdout);
  assert.equal(stop1.decision, 'block');
  assert.match(stop1.reason, /task-missing-test-evidence/);
  runHook('diff-post-tool.mjs', { hook_event_name: 'PostToolUse', tool_name: 'Bash', cwd: fx.root, tool_input: { command: 'npm test' }, tool_response: { exitCode: 0, stdout: 'tests 4\npass 4\nfail 0' } });
  const stop2 = runHook('diff-stop.mjs', { hook_event_name: 'Stop', cwd: fx.root });
  assert.ok(!stop2.stdout.includes('"block"'), stop2.stdout);
  const guard = guardOf(fx);
  const hunks = computeLiveDelta(guard, getActiveTask(guard)).files[0].hunks;
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [hunks[1].id], env });
  applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, env });
  const report = buildTaskReport(fx.root, { env });
  assert.equal(report.verification.test.status, 'TEST_EVIDENCE_STALE');
  assert.equal(report.verification.invalidatedByRecovery, true);
  const stop3 = JSON.parse(runHook('diff-stop.mjs', { hook_event_name: 'Stop', cwd: fx.root }).stdout);
  assert.equal(stop3.decision, 'block');
  assert.match(stop3.reason, /TEST_EVIDENCE_STALE|stale/i);
});

test('task report states unknown values honestly and CLI exit codes are stable', (t) => {
  const fx = makeRepo(t);
  assert.equal(runCli(['bogus', '--project', fx.root]).status, 2);
  assert.equal(runCli(['undo', 'task-404', '--project', fx.root]).status, 2);
  assert.equal(runCli(['start', '--project', fx.root, '--name', 'Report']).status, 0);
  assert.equal(runCli(['start', '--project', fx.root, '--name', 'Again']).status, 3);
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 1: 'x' }));
  const text = runCli(['report', '--project', fx.root]);
  assert.equal(text.status, 0);
  assert.match(text.stdout, /Build:\s+NOT_EXECUTED/);
  assert.match(text.stdout, /Status: UNVERIFIED/);
  assert.match(text.stdout, /does not prove the software is bug-free/);
  const finish = runCli(['finish', '--project', fx.root, '--json']);
  assert.equal(finish.status, 0);
  assert.equal(finish.json.completionStatus, 'UNVERIFIED');
  assert.equal(runCli(['verify', '--project', fx.root]).status, 2, 'no active task');
});

test('active task scope, profile budget and task verification govern Diff Guard hooks without session conflicts', (t) => {
  const fx = makeRepo(t, {
    files: { 'tests/ok.test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n" },
    policy: {
      mode: 'strict',
      scope: { include: ['src/auth/**'] },
      limits: { maxChangedFiles: 2, maxChangedLines: 50, maxDeletedFiles: 0 },
      verification: { commands: { test: 'node --test tests/ok.test.mjs' } },
    },
  });
  // Task 1 edits src/auth/login.ts and finishes uncommitted.
  startTask(fx.root, { name: 'Task 1 auth', scope: ['src/auth/**'], env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 2: 'task 1 auth fix' }));
  finishTask(fx.root, { env });

  // Task 2 uses a different scope and refactor budget (100 files > static policy limit 2).
  startTask(fx.root, { name: 'Task 2 payments refactor', profile: 'refactor', scope: ['src/payments/**'], env });
  const denied = runHook('diff-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'Edit',
    cwd: fx.root,
    tool_input: { file_path: join(fx.root, 'src', 'auth', 'session.ts') },
  });
  assert.equal(denied.status, 2, 'Task 2 scope must reject src/auth/session.ts');

  for (let i = 0; i < 4; i++) {
    const rel = `src/payments/p${i}.ts`;
    const pre = runHook('diff-pre-tool.mjs', {
      hook_event_name: 'PreToolUse',
      tool_name: 'Write',
      tool_use_id: `t2-${i}`,
      cwd: fx.root,
      tool_input: { file_path: join(fx.root, ...rel.split('/')), content: `export const p = ${i};\n` },
    });
    assert.equal(pre.status, 0, `Task 2 scope must allow ${rel}: ${pre.stderr}`);
    fx.write(rel, `export const p = ${i};\n`);
    runHook('diff-post-tool.mjs', {
      hook_event_name: 'PostToolUse',
      tool_name: 'Write',
      tool_use_id: `t2-${i}`,
      cwd: fx.root,
      tool_input: { file_path: join(fx.root, ...rel.split('/')), content: `export const p = ${i};\n` },
    });
  }

  // `llmkit-task verify` records into the task ledger and must satisfy the Stop Completion Guard directly.
  assert.equal(runCli(['verify', '--project', fx.root]).status, 0);
  const diffEval = evaluateProjectDiff(fx.root, { externalStateDir: null, secret: null });
  assert.equal(diffEval.status, 'PASS', JSON.stringify(diffEval.violations));
  const stop = runHook('diff-stop.mjs', { hook_event_name: 'Stop', cwd: fx.root });
  assert.ok(!stop.stdout.includes('"block"'), stop.stdout);
});

test('review --select, mutually exclusive undo selectors, and post-recovery verify <task-id> work via CLI', async (t) => {
  const { applyRecoveryPlan } = await import('./tasks/recovery.mjs');
  const fx = makeRepo(t, {
    files: { 'tests/ok.test.mjs': "import test from 'node:test';\ntest('ok', () => {});\n" },
    policy: { verification: { commands: { test: 'node --test tests/ok.test.mjs' } } },
  });
  startTask(fx.root, { name: 'CLI review and re-verify', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 2: 'keep me', 25: 'undo me' }));
  assert.equal(runCli(['verify', '--project', fx.root]).status, 0);
  finishTask(fx.root, { env });

  assert.equal(runCli(['review', 'task-001', '--no-interactive', '--project', fx.root]).status, 0);
  const hunks = loadTaskDelta(guardOf(fx), loadTask(guardOf(fx).store, 'task-001')).files[0].hunks;
  const rev = runCli(['review', 'task-001', '--select', hunks[1].id, '--project', fx.root, '--json']);
  assert.equal(rev.status, 0, rev.stderr);
  assert.equal(rev.json.summary.hunksToRevert, 1);

  assert.equal(
    runCli(['undo', 'task-001', '--file', 'src/auth/login.ts', '--outside-scope', '--project', fx.root]).status,
    2,
    'mutually exclusive selectors must fail with exit 2',
  );

  applyRecoveryPlan(fx.root, { planId: rev.json.planId, confirm: rev.json.confirmToken, env });
  assert.equal(buildTaskReport(fx.root, { taskId: 'task-001', env }).verification.test.status, 'TEST_EVIDENCE_STALE');
  const reverify = runCli(['verify', 'task-001', '--project', fx.root]);
  assert.equal(reverify.status, 0, reverify.stderr);
  assert.equal(buildTaskReport(fx.root, { taskId: 'task-001', env }).verification.test.status, 'PASSED');
});
