import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { buildTaskReport, computeLiveDelta, finishTask, getActiveTask, loadTaskDelta, loadTaskGuard, startTask, taskPostToolUse, taskPreToolUse } from './tasks/engine.mjs';
import { applyRecoveryPlan, buildRecoveryUndoPlan, buildUndoPlan, recoveryHistory } from './tasks/recovery.mjs';
import { loadTask, sha256Hex } from './tasks/store.mjs';
import { agentWrite, devEnv, makeRepo, numbered, replaceLines, runCli } from './tasks/test-helpers.mjs';

const env = devEnv;
const guardOf = (fx) => loadTaskGuard(fx.root, { env });
const hunksOf = (fx, taskId, rel) => {
  const guard = guardOf(fx);
  return loadTaskDelta(guard, loadTask(guard.store, taskId)).files.find((e) => e.path === rel).hunks;
};
const apply = (fx, plan, extra = {}) => applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, env, ...extra });
const indexStage = (fx) => fx.git('ls-files', '--stage');

function threeHunkTask(fx) {
  startTask(fx.root, { name: 'Fix authentication', scope: ['src/auth/**', 'tests/**'], env });
  const original = fx.read('src/auth/login.ts');
  agentWrite(fx, 'src/auth/login.ts', replaceLines(original, { 3: 'fix token validation', 18: 'remove rate limiter', 33: 'improve error handling' }));
  return original;
}

// Selective recovery

test('revert the second of three hunks in one file and keep the first and third', (t) => {
  const fx = makeRepo(t);
  const original = threeHunkTask(fx);
  const hunks = hunksOf(fx, 'task-001', 'src/auth/login.ts');
  assert.equal(hunks.length, 3);
  const before = fx.read('src/auth/login.ts');
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [hunks[1].id], env });
  assert.equal(fx.read('src/auth/login.ts'), before, 'preview never mutates');
  const res = apply(fx, plan);
  assert.equal(res.status, 'COMPLETED');
  const expected = replaceLines(original, { 3: 'fix token validation', 33: 'improve error handling' });
  assert.equal(fx.read('src/auth/login.ts'), expected);
  assert.equal(sha256Hex(fx.readBytes('src/auth/login.ts')), plan.items[0].expectedResult.sha256);
  const remaining = computeLiveDelta(guardOf(fx), getActiveTask(guardOf(fx))).files[0].hunks;
  assert.equal(remaining.length, 2);
});

test('revert multiple selected hunks, preserve the unselected one, and reject unknown hunk ids', (t) => {
  const fx = makeRepo(t);
  const original = threeHunkTask(fx);
  const hunks = hunksOf(fx, 'task-001', 'src/auth/login.ts');
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [hunks[0].id, hunks[2].id], env });
  apply(fx, plan);
  assert.equal(fx.read('src/auth/login.ts'), replaceLines(original, { 18: 'remove rate limiter' }));
  assert.throws(() => buildUndoPlan(fx.root, { taskId: 'task-001', hunks: ['hdeadbeef0000'], env }), /Unknown hunk/);
});

test('undo two of five files while three intended changes stay byte-identical', (t) => {
  const fx = makeRepo(t, { files: { 'src/auth/a.ts': 'a\n', 'src/auth/b.ts': 'b\n', 'src/auth/c.ts': 'c\n' } });
  startTask(fx.root, { name: 'Five files', env });
  for (const f of ['src/auth/a.ts', 'src/auth/b.ts', 'src/auth/c.ts', 'src/auth/session.ts', 'src/payments/checkout.ts']) {
    agentWrite(fx, f, `${fx.read(f)}changed ${f}\n`);
  }
  const keep = Object.fromEntries(['src/auth/a.ts', 'src/auth/b.ts', 'src/auth/c.ts'].map((f) => [f, fx.read(f)]));
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', files: ['src/auth/session.ts', 'src/payments/checkout.ts'], env });
  assert.equal(plan.summary.eligible, 2);
  apply(fx, plan);
  assert.equal(fx.read('src/auth/session.ts'), numbered(20, 'session'));
  assert.equal(fx.read('src/payments/checkout.ts'), numbered(20, 'checkout'));
  for (const [f, content] of Object.entries(keep)) {
    assert.equal(fx.read(f), content);
  }
  const report = buildTaskReport(fx.root, { env });
  assert.equal(report.recoveryState, 'PARTIALLY_RESTORED');
});

test('--outside-scope selects only established scope violations', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Auth only', scope: ['src/auth/**'], env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 2: 'auth fix' }));
  agentWrite(fx, 'src/payments/checkout.ts', 'unrelated payment refactor\n');
  fx.write('README.md', 'external edit outside scope\n');
  const res = runCli(['undo', 'task-001', '--outside-scope', '--dry-run', '--project', fx.root, '--json']);
  assert.equal(res.status, 0, res.stderr);
  assert.deepEqual(res.json.items.map((i) => i.path), ['src/payments/checkout.ts']);
  const applied = runCli(['recovery', 'apply', res.json.planId, '--confirm', res.json.confirmToken, '--project', fx.root, '--json']);
  assert.equal(applied.status, 0, applied.stderr + applied.stdout);
  assert.equal(fx.read('src/payments/checkout.ts'), numbered(20, 'checkout'));
  assert.match(fx.read('src/auth/login.ts'), /auth fix/);
  assert.equal(fx.read('README.md'), 'external edit outside scope\n', 'unattributed developer edits are untouched');
});

test('adjacent hunks recover independently with an adjacency warning; dependent hunks warn about remaining references', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Adjacent', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 10: 'edit A', 12: 'edit B' }));
  let hunks = computeLiveDelta(guardOf(fx), getActiveTask(guardOf(fx))).files[0].hunks;
  assert.equal(hunks.length, 2);
  let plan = buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [hunks[1].id], env });
  assert.ok(plan.items[0].warnings.some((w) => w.code === 'ADJACENT_HUNKS'));
  apply(fx, plan);
  assert.match(fx.read('src/auth/login.ts'), /edit A/);
  assert.doesNotMatch(fx.read('src/auth/login.ts'), /edit B/);
  finishTask(fx.root, { env });

  startTask(fx.root, { name: 'Dependent', env });
  const src = fx.read('src/auth/session.ts');
  agentWrite(fx, 'src/auth/session.ts', replaceLines(src, { 2: 'function validateToken(t) { return Boolean(t); }', 15: 'const ok = validateToken(input);' }));
  hunks = computeLiveDelta(guardOf(fx), getActiveTask(guardOf(fx))).files.find((e) => e.path === 'src/auth/session.ts').hunks;
  plan = buildUndoPlan(fx.root, { taskId: 'task-002', hunks: [hunks[0].id], env });
  assert.ok(plan.items[0].warnings.some((w) => w.code === 'DEPENDENCY_POSSIBLE' && /validateToken/.test(w.detail)));
  assert.equal(plan.requiresFreshVerification, true);
});

test('repeated or overlapping context after the task ends is rejected instead of guessed', (t) => {
  const block = 'if (x) {\n  return 1;\n}\n';
  const fx = makeRepo(t, { files: { 'src/auth/repeat.ts': `${block}${block}${block}` } });
  startTask(fx.root, { name: 'Repeat', env });
  agentWrite(fx, 'src/auth/repeat.ts', `${block}if (x) {\n  return 2;\n}\n${block}`);
  finishTask(fx.root, { env });
  const [hunk] = hunksOf(fx, 'task-001', 'src/auth/repeat.ts');
  // External edit duplicates the changed block, so the postimage+context now occurs twice.
  fx.write('src/auth/repeat.ts', `${block}if (x) {\n  return 2;\n}\n${block}if (x) {\n  return 2;\n}\n${block}`);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [hunk.id], env });
  assert.equal(plan.items[0].status, 'CONFLICT');
  assert.equal(plan.items[0].conflicts[0].code, 'CONFLICT_AMBIGUOUS_CONTEXT');
  assert.throws(() => apply(fx, plan), /no eligible items/);
});

test('undoing Task A preserves Task B, and overlapping edits raise a conflict', (t) => {
  const fx = makeRepo(t);
  const original = fx.read('src/auth/login.ts');
  startTask(fx.root, { name: 'Task A', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(original, { 10: 'task A line' }));
  finishTask(fx.root, { env });
  startTask(fx.root, { name: 'Task B', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 35: 'task B line' }));
  finishTask(fx.root, { env });
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  assert.equal(plan.items[0].action, 'REVERT_TASK_CONTRIBUTION');
  assert.equal(plan.items[0].status, 'ELIGIBLE');
  apply(fx, plan);
  assert.equal(fx.read('src/auth/login.ts'), replaceLines(original, { 35: 'task B line' }));

  startTask(fx.root, { name: 'Task C', env });
  agentWrite(fx, 'src/auth/session.ts', replaceLines(fx.read('src/auth/session.ts'), { 5: 'task C line' }));
  finishTask(fx.root, { env });
  startTask(fx.root, { name: 'Task D overlaps C', env });
  agentWrite(fx, 'src/auth/session.ts', replaceLines(fx.read('src/auth/session.ts'), { 5: 'task D rewrote the same line' }));
  finishTask(fx.root, { env });
  const conflict = buildUndoPlan(fx.root, { taskId: 'task-003', env });
  assert.equal(conflict.items[0].status, 'CONFLICT');
  assert.equal(conflict.items[0].conflicts[0].code, 'CONFLICT_OVERLAPPING_HUNKS');
  assert.match(conflict.items[0].conflicts[0].detail, /task-004/);
  const cli = runCli(['undo', 'task-003', '--project', fx.root]);
  assert.equal(cli.status, 3);

  // Task F inserts an import at line 0 after Task E edited line 2: Task E must still revert cleanly.
  startTask(fx.root, { name: 'Task E near top', env });
  agentWrite(fx, 'src/payments/checkout.ts', replaceLines(fx.read('src/payments/checkout.ts'), { 1: 'task E line 2' }));
  finishTask(fx.root, { env });
  startTask(fx.root, { name: 'Task F top import', env });
  agentWrite(fx, 'src/payments/checkout.ts', 'import { ok } from "node:assert";\n' + fx.read('src/payments/checkout.ts'));
  finishTask(fx.root, { env });
  const topPlan = buildUndoPlan(fx.root, { taskId: 'task-005', env });
  assert.equal(topPlan.items[0].status, 'ELIGIBLE');
  apply(fx, topPlan);
  assert.match(fx.read('src/payments/checkout.ts'), /^import \{ ok \} from "node:assert";\ncheckout 1\ncheckout 2\n/);
});

test('external developer edits block overlapping recovery but leave separable hunks eligible', (t) => {
  const fx = makeRepo(t);
  const original = threeHunkTask(fx);
  finishTask(fx.root, { env });
  const current = fx.read('src/auth/login.ts');
  fx.write('src/auth/login.ts', replaceLines(current, { 18: 'developer rewrote this line' }));
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', files: ['src/auth/login.ts'], env });
  const item = plan.items[0];
  assert.equal(item.status, 'PARTIAL');
  assert.equal(item.skippedHunks.length, 1);
  assert.equal(item.skippedHunks[0].code, 'CONFLICT_EXTERNAL_MODIFICATION');
  apply(fx, plan);
  assert.equal(fx.read('src/auth/login.ts'), replaceLines(original, { 18: 'developer rewrote this line' }));
});

test('created files require explicit deletion approval; deleted files are recreated; binaries restore exactly', (t) => {
  const binary = Buffer.from([0, 1, 2, 3, 250, 251, 252, 0, 10, 13]);
  const fx = makeRepo(t, { files: { 'assets/logo.bin': binary, 'src/auth/old.ts': 'legacy\n' } });
  startTask(fx.root, { name: 'Structural', env });
  agentWrite(fx, 'src/auth/new.ts', 'export const created = true;\n', { tool: 'Write' });
  agentWrite(fx, 'src/auth/old.ts', null, { tool: 'apply_patch' });
  agentWrite(fx, 'assets/logo.bin', Buffer.from([9, 9, 9, 0]), { tool: 'Write' });
  const guard = guardOf(fx);
  const delta = computeLiveDelta(guard, getActiveTask(guard));
  const bin = delta.files.find((e) => e.path === 'assets/logo.bin');
  assert.equal(bin.textual, false);
  assert.throws(() => buildUndoPlan(fx.root, { taskId: 'task-001', hunks: ['hnothere00000'], env }), /Unknown hunk/);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  assert.equal(plan.requiresDeletionApproval, true);
  assert.throws(() => apply(fx, plan), /--approve-deletions/);
  const res = apply(fx, plan, { approveDeletions: true });
  assert.equal(res.status, 'COMPLETED');
  assert.equal(existsSync(join(fx.root, 'src', 'auth', 'new.ts')), false);
  assert.equal(fx.read('src/auth/old.ts'), 'legacy\n');
  assert.deepEqual(fx.readBytes('assets/logo.bin'), binary);
  assert.equal(buildTaskReport(fx.root, { env }).recoveryState, 'FULLY_RESTORED');
});

test('renames are tracked as a structural pair and undone safely', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Rename', env });
  const content = fx.read('src/auth/session.ts');
  const id = 'rename-1';
  taskPreToolUse(fx.root, { tool: 'apply_patch', paths: ['src/auth/session.ts', 'src/auth/sessions.ts'], hookEventId: id }, { env });
  fx.write('src/auth/sessions.ts', content);
  unlinkSync(join(fx.root, 'src', 'auth', 'session.ts'));
  taskPostToolUse(fx.root, { tool: 'apply_patch', paths: ['src/auth/session.ts', 'src/auth/sessions.ts'], hookEventId: id }, { env });
  const guard = guardOf(fx);
  const delta = computeLiveDelta(guard, getActiveTask(guard));
  assert.equal(delta.files.find((e) => e.path === 'src/auth/session.ts').renamedTo, 'src/auth/sessions.ts');
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', files: ['src/auth/session.ts', 'src/auth/sessions.ts'], env });
  apply(fx, plan, { approveDeletions: true });
  assert.equal(fx.read('src/auth/session.ts'), content);
  assert.equal(existsSync(join(fx.root, 'src', 'auth', 'sessions.ts')), false);
});

// Developer work preservation

test('recovery restores the developer dirty version (B), never HEAD (A), and leaves untracked files alone', (t) => {
  const fx = makeRepo(t);
  const versionB = replaceLines(fx.read('src/auth/login.ts'), { 0: 'developer uncommitted work' });
  fx.write('src/auth/login.ts', versionB);
  fx.write('scratch/untracked.txt', 'mine\n');
  startTask(fx.root, { name: 'Dirty baseline', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(versionB, { 20: 'agent change' }));
  const guard = guardOf(fx);
  assert.equal(getActiveTask(guard).files['src/auth/login.ts'].baseline.provenance, 'TASK_START_VERIFIED');
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  apply(fx, plan);
  assert.equal(fx.read('src/auth/login.ts'), versionB);
  assert.equal(fx.read('scratch/untracked.txt'), 'mine\n');
});

test('staged changes are never modified, including staged and unstaged changes in the same file', (t) => {
  const fx = makeRepo(t);
  fx.write('src/auth/session.ts', replaceLines(fx.read('src/auth/session.ts'), { 0: 'staged developer change' }));
  fx.git('add', 'src/auth/session.ts');
  fx.write('src/auth/session.ts', replaceLines(fx.read('src/auth/session.ts'), { 1: 'unstaged developer change' }));
  const stagedBefore = indexStage(fx);
  startTask(fx.root, { name: 'Staged', env });
  const devState = fx.read('src/auth/session.ts');
  agentWrite(fx, 'src/auth/session.ts', replaceLines(devState, { 10: 'agent change' }));
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  assert.ok(plan.items[0].warnings.some((w) => w.code === 'STAGED_CHANGES_PRESENT'));
  apply(fx, plan);
  assert.equal(fx.read('src/auth/session.ts'), devState);
  assert.equal(indexStage(fx), stagedBefore);
});

test('a changed index entry, a branch switch or a file replaced after preview invalidates the plan', (t) => {
  const fx = makeRepo(t);
  threeHunkTask(fx);
  const hunks = hunksOf(fx, 'task-001', 'src/auth/login.ts');
  let plan = buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [hunks[0].id], env });
  fx.write('src/auth/login.ts', fx.read('src/auth/login.ts') + 'late edit\n');
  assert.throws(() => apply(fx, plan), /PLAN_INVALIDATED \(CONFLICT_CONTENT_CHANGED\)/);
  plan = buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [hunksOf(fx, 'task-001', 'src/auth/login.ts')[0].id], env });
  fx.git('add', 'src/auth/login.ts');
  assert.throws(() => apply(fx, plan), /CONFLICT_INDEX_CHANGED/);
  fx.git('reset', '-q');
  finishTask(fx.root, { env });
  fx.git('stash', '-u');
  fx.git('checkout', '-q', '-b', 'other');
  fx.git('stash', 'pop');
  const branchPlan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  assert.equal(branchPlan.items[0].conflicts.some((c) => c.code === 'CONFLICT_BRANCH_CHANGED'), true);
});

test('developer edits during and after a task are preserved when they do not overlap; mid-task commits are tolerated', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Mid-task commit', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 5: 'agent edit' }));
  fx.git('add', '-A', '--', 'src');
  fx.git('commit', '-q', '-m', 'mid-task commit');
  fx.write('src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 30: 'developer edit during task' }));
  finishTask(fx.root, { env });
  fx.write('src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 38: 'developer edit after task' }));
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', files: ['src/auth/login.ts'], env });
  assert.equal(plan.items[0].status, 'ELIGIBLE');
  apply(fx, plan);
  const text = fx.read('src/auth/login.ts');
  assert.doesNotMatch(text, /agent edit/);
  assert.match(text, /developer edit during task/);
  assert.match(text, /developer edit after task/);
});

test('CRLF files keep their line endings through hunk recovery; UTF-16 files only allow whole-file recovery', (t) => {
  const crlf = numbered(12).replace(/\n/g, '\r\n');
  const utf16 = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\r\nworld\r\n', 'utf16le')]);
  const fx = makeRepo(t, { files: { 'src/auth/win.ts': crlf, 'src/auth/wide.txt': utf16 } });
  startTask(fx.root, { name: 'Encodings', env });
  agentWrite(fx, 'src/auth/win.ts', crlf.replace('line 2\r\n', 'LINE TWO\r\n').replace('line 10\r\n', 'LINE TEN\r\n'));
  agentWrite(fx, 'src/auth/wide.txt', Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from('hello\r\nthere\r\n', 'utf16le')]));
  const hunks = hunksOf(fx, 'task-001', 'src/auth/win.ts');
  apply(fx, buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [hunks[0].id], env }));
  assert.equal(fx.read('src/auth/win.ts'), crlf.replace('line 10\r\n', 'LINE TEN\r\n'));
  const wide = loadTaskDelta(guardOf(fx), getActiveTask(guardOf(fx))).files.find((e) => e.path === 'src/auth/wide.txt');
  assert.equal(wide.textual, false);
  const whole = buildUndoPlan(fx.root, { taskId: 'task-001', files: ['src/auth/wide.txt'], env });
  apply(fx, whole);
  assert.deepEqual(fx.readBytes('src/auth/wide.txt'), utf16);
  // If a textual file is converted to invalid UTF-8 after task completion, hunk recovery refuses with CONFLICT_ENCODING_UNSUPPORTED.
  finishTask(fx.root, { env });
  const winHunk = hunksOf(fx, 'task-001', 'src/auth/win.ts')[0];
  fx.write('src/auth/win.ts', Buffer.from([0xff, 0xfe, 0x61, 0x00]));
  const badEnc = buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [winHunk.id], env });
  assert.equal(badEnc.items[0].status, 'CONFLICT');
  assert.equal(badEnc.items[0].conflicts[0].code, 'CONFLICT_ENCODING_UNSUPPORTED');
});

// Recovery transactions

test('recovery-of-recovery restores the pre-recovery state with the same authorization requirements', (t) => {
  const fx = makeRepo(t);
  threeHunkTask(fx);
  const before = fx.read('src/auth/login.ts');
  const hunks = hunksOf(fx, 'task-001', 'src/auth/login.ts');
  const res = apply(fx, buildUndoPlan(fx.root, { taskId: 'task-001', hunks: [hunks[1].id], env }));
  const history = recoveryHistory(fx.root, { taskId: 'task-001', env });
  assert.equal(history[0].recoveryId, res.recoveryId);
  const undo = buildRecoveryUndoPlan(fx.root, { recoveryId: res.recoveryId, env });
  assert.throws(() => applyRecoveryPlan(fx.root, { planId: undo.planId, confirm: undo.confirmToken, env: { ...env, CODEX_THREAD_ID: 'x' } }), /agent runtime/);
  apply(fx, undo);
  assert.equal(fx.read('src/auth/login.ts'), before);
  assert.throws(() => apply(fx, undo), /single-use/);
});

test('operation-level recovery uses intermediate history and reports dependent later operations', (t) => {
  const fx = makeRepo(t, { policy: { checkpoints: { history: true }, recovery: { granularity: ['task', 'file', 'hunk', 'operation'] } } });
  startTask(fx.root, { name: 'History', env });
  const original = fx.read('src/auth/login.ts');
  agentWrite(fx, 'src/auth/login.ts', replaceLines(original, { 4: 'op one' }));
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 30: 'op two' }));
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 30: 'op three rewrites op two' }));
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', operation: 'op-001', env });
  assert.equal(plan.items[0].status, 'ELIGIBLE');
  apply(fx, plan);
  assert.equal(fx.read('src/auth/login.ts'), replaceLines(original, { 30: 'op three rewrites op two' }));
  const dependent = buildUndoPlan(fx.root, { taskId: 'task-001', operation: 'op-002', env });
  assert.equal(dependent.items[0].status, 'CONFLICT');
  assert.equal(dependent.items[0].conflicts[0].code, 'CONFLICT_DEPENDENT_OPERATION');
});

test('an interrupted recovery transaction stays visible and blocks verified completion', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Interrupted', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 3: 'a' }));
  agentWrite(fx, 'src/auth/session.ts', replaceLines(fx.read('src/auth/session.ts'), { 3: 'b' }));
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  assert.throws(() => apply(fx, plan, { faultInjection: { interruptAfter: 1 } }), /fault injection/);
  const history = recoveryHistory(fx.root, { taskId: 'task-001', env });
  assert.equal(history[0].status, 'APPLYING');
  assert.deepEqual(history[0].files.map((f) => f.status), ['VERIFIED', 'APPLYING']);
  const report = buildTaskReport(fx.root, { env });
  assert.ok(report.findings.some((f) => f.code === 'task-recovery-incomplete'));
  assert.equal(report.completionStatus, 'VIOLATIONS_PENDING');
});

test('modified Git renames are paired in the task delta', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Modified rename', env });
  const id = 'mod-rename-1';
  taskPreToolUse(fx.root, { tool: 'apply_patch', paths: ['src/auth/session.ts', 'src/auth/sessions.ts'], hookEventId: id }, { env });
  fx.git('mv', 'src/auth/session.ts', 'src/auth/sessions.ts');
  fx.write('src/auth/sessions.ts', replaceLines(fx.read('src/auth/sessions.ts'), { 1: 'session 2 modified' }));
  fx.git('add', 'src/auth/sessions.ts');
  taskPostToolUse(fx.root, { tool: 'apply_patch', paths: ['src/auth/session.ts', 'src/auth/sessions.ts'], hookEventId: id }, { env });
  const delta = computeLiveDelta(guardOf(fx), getActiveTask(guardOf(fx)));
  assert.equal(delta.files.find((e) => e.path === 'src/auth/session.ts').renamedTo, 'src/auth/sessions.ts');
  assert.equal(delta.files.find((e) => e.path === 'src/auth/sessions.ts').renamedFrom, 'src/auth/session.ts');
});

test('POSIX mode-only changes are detected and recovered without modifying file bytes', { skip: process.platform === 'win32' }, (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Mode change', env });
  const full = join(fx.root, 'src', 'auth', 'login.ts');
  const origMode = statSync(full).mode & 0o777;
  const nextMode = origMode === 0o755 ? 0o644 : 0o755;
  taskPreToolUse(fx.root, { tool: 'Edit', paths: ['src/auth/login.ts'], hookEventId: 'mode-1' }, { env });
  chmodSync(full, nextMode);
  taskPostToolUse(fx.root, { tool: 'Edit', paths: ['src/auth/login.ts'], hookEventId: 'mode-1' }, { env });
  const delta = computeLiveDelta(guardOf(fx), getActiveTask(guardOf(fx)));
  const entry = delta.files.find((e) => e.path === 'src/auth/login.ts');
  assert.equal(entry.kind, 'permission-changed');
  assert.equal(entry.permissionChanged, true);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', files: ['src/auth/login.ts'], env });
  assert.equal(plan.items[0].action, 'RESTORE_MODE');
  apply(fx, plan);
  assert.equal(statSync(full).mode & 0o777, origMode);
});
