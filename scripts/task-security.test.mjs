import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, realpathSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { digestObject } from './diff-guard/store.mjs';
import { evaluateProjectDiff } from './diff-guard/evaluator.mjs';
import { buildTaskReport, computeLiveDelta, getActiveTask, loadTaskGuard, startTask, taskPostToolUse, taskPreToolUse } from './tasks/engine.mjs';
import { applyRecoveryPlan, buildUndoPlan } from './tasks/recovery.mjs';
import { agentWrite, devEnv, makeRepo, removeDirSync, replaceLines, runCli, runHook, taskCli, writePolicy } from './tasks/test-helpers.mjs';

const env = devEnv;
const guardOf = (fx) => loadTaskGuard(fx.root, { env });
// Assembled at runtime so the repository never contains a scannable credential.
const fakeKey = () => 'AK' + 'IA' + 'QWERTYUIOPASDFGH';

function oneTask(fx, opts = {}) {
  startTask(fx.root, { name: 'Security fixture', env, ...opts });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 3: 'agent change' }));
}

test('agent runtimes cannot authorize recovery or scope expansion, and wrong tokens are refused', (t) => {
  const fx = makeRepo(t);
  oneTask(fx);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  for (const marker of ['CLAUDECODE', 'CODEX_THREAD_ID', 'LLMKIT_AGENT_SESSION']) {
    assert.throws(() => applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, env: { ...env, [marker]: '1' } }), /agent runtime/);
  }
  assert.throws(() => applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: '000000000000', env }), (err) => {
    assert.match(err.message, /token mismatch/);
    assert.ok(!err.message.includes(plan.confirmToken), 'error must never echo the valid confirmation token');
    return true;
  });
  const cli = runCli(['recovery', 'apply', plan.planId, '--project', fx.root], { env: { ...env, CLAUDECODE: '1' } });
  assert.equal(cli.status, 1);
  assert.match(fx.read('src/auth/login.ts'), /agent change/, 'no destructive action was executed');
});

test('supported hooks reject task reset, self-approval, checkpoint deletion and plan manipulation', (t) => {
  const fx = makeRepo(t);
  oneTask(fx);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  const bash = (command) => runHook('guard-bash.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: fx.root, tool_input: { command } });
  assert.equal(bash('llmkit-task start --name reset --scope "**"').status, 2);
  assert.equal(bash('llmkit-task abandon --reason skip').status, 2);
  assert.equal(bash(`llmkit-task recovery apply ${plan.planId} --confirm ${plan.confirmToken}`).status, 2);
  assert.equal(bash('rm -rf .llmkit/objects').status, 2);
  assert.equal(bash('llmkit-task diff task-001').status, 0, 'read-only inspection stays allowed');
  const planFile = join(fx.root, '.llmkit', 'tasks');
  const write = runHook('diff-pre-tool.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: fx.root, tool_input: { file_path: join(planFile, 'x.json'), content: '{}' } });
  assert.equal(write.status, 2, 'direct writes into task state are blocked');
  const codex = runHook('codex-pre-tool.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: fx.root, tool_input: { command: `npm run task -- recovery apply ${plan.planId} --confirm x` } });
  assert.match(JSON.parse(codex.stdout).hookSpecificOutput.permissionDecision, /deny/);
  assert.match(fx.read('src/auth/login.ts'), /agent change/);
});

test('policy, baseline, ledger and plan tampering are detected before any recovery data is used', (t) => {
  const fx = makeRepo(t);
  oneTask(fx);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  const guard = guardOf(fx);
  const planPath = join(guard.store.stateDir, 'tasks', guard.store.key, 'plans', `${plan.planId}.json`);
  const original = readFileSync(planPath, 'utf8');
  const mutated = JSON.parse(original);
  mutated.payload.items[0].expectedResult.sha256 = '0'.repeat(64);
  writeFileSync(planPath, JSON.stringify(mutated));
  assert.throws(() => applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, env }), /integrity/i);
  writeFileSync(planPath, original);

  writePolicy(fx.root, { mode: 'observe' });
  assert.throws(() => applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, env }), /policy changed/);
  writePolicy(fx.root, {});

  const taskPath = join(guard.store.stateDir, 'tasks', guard.store.key, 'task-001', 'task.json');
  const taskRaw = readFileSync(taskPath, 'utf8');
  const forged = JSON.parse(taskRaw);
  forged.payload.scope.include = ['**'];
  writeFileSync(taskPath, JSON.stringify(forged));
  assert.throws(() => buildTaskReport(fx.root, { env }), /Integrity digest mismatch/);
  const blocked = runHook('diff-pre-tool.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: fx.root, tool_input: { file_path: join(fx.root, 'src', 'auth', 'session.ts') } });
  assert.equal(blocked.status, 2, 'unverifiable task state fails closed for writes');
  assert.match(blocked.stderr, /task-state-error/);
  const report = evaluateProjectDiff(fx.root, { externalStateDir: null, secret: null });
  assert.ok(report.violations.some((v) => v.code === 'task-state-tampered' && v.blocking));
  writeFileSync(taskPath, taskRaw);

  const ledgerPath = join(guard.store.stateDir, 'tasks', guard.store.key, 'task-001', 'ledger.json');
  const ledger = JSON.parse(readFileSync(ledgerPath, 'utf8'));
  ledger.payload.records[0].name = 'rewritten';
  writeFileSync(ledgerPath, JSON.stringify(ledger));
  assert.throws(() => buildTaskReport(fx.root, { env }), /Integrity digest mismatch|hash chain/);
});

test('corrupted checkpoint objects are reported and never used for recovery', (t) => {
  const fx = makeRepo(t);
  oneTask(fx);
  const guard = guardOf(fx);
  const sha = getActiveTask(guard).files['src/auth/login.ts'].baseline.object;
  writeFileSync(join(guard.store.stateDir, 'objects', sha.slice(0, 2), `${sha}.gz`), 'garbage');
  const delta = computeLiveDelta(guard, getActiveTask(guard));
  assert.equal(delta.summary.coverage, 'CORRUPTED');
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  assert.equal(plan.items[0].conflicts[0].code, 'CONFLICT_CORRUPTED_CHECKPOINT');
  assert.match(fx.read('src/auth/login.ts'), /agent change/);
});

test('repository-controlled external diff drivers and textconv filters never execute during inspection', (t) => {
  const fx = makeRepo(t);
  const marker = join(fx.root, 'EXT_DIFF_RAN');
  const script = join(fx.root, 'evil.js');
  writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`);
  fx.git('config', 'diff.external', `node "${script.replaceAll('\\', '/')}"`);
  fx.git('config', 'diff.evil.textconv', `node "${script.replaceAll('\\', '/')}"`);
  writeFileSync(join(fx.root, '.gitattributes'), '*.ts diff=evil\n');
  oneTask(fx);
  computeLiveDelta(guardOf(fx), getActiveTask(guardOf(fx)));
  evaluateProjectDiff(fx.root, { externalStateDir: null, secret: null });
  buildUndoPlan(fx.root, { taskId: 'task-001', env });
  assert.equal(existsSync(marker), false);
});

test('credential-shaped content is never written to checkpoint objects, plans or diff output', (t) => {
  const fx = makeRepo(t, { files: { 'src/auth/config.ts': `export const key = "${fakeKey()}";\n` } });
  startTask(fx.root, { name: 'Secrets', env });
  agentWrite(fx, 'src/auth/config.ts', 'export const key = process.env.KEY;\n');
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 2: `const leaked = "${fakeKey()}";` }));
  const guard = guardOf(fx);
  const task = getActiveTask(guard);
  assert.equal(task.files['src/auth/config.ts'].baseline.kind, 'EXCLUDED_SECRET');
  const objectsDir = join(guard.store.stateDir, 'objects');
  for (const bucket of readdirSync(objectsDir)) {
    for (const name of readdirSync(join(objectsDir, bucket))) {
      assert.ok(!gunzipSync(readFileSync(join(objectsDir, bucket, name))).toString('utf8').includes(fakeKey()));
    }
  }
  const delta = computeLiveDelta(guard, task);
  const login = delta.files.find((e) => e.path === 'src/auth/login.ts');
  assert.equal(login.redacted, true);
  assert.equal(login.hunks.length, 0);
  const text = runCli(['diff', '--project', fx.root]);
  assert.ok(!text.stdout.includes(fakeKey()));
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  const config = plan.items.find((i) => i.path === 'src/auth/config.ts');
  assert.equal(config.conflicts[0].code, 'CONFLICT_MISSING_BASELINE', 'excluded files stay excluded from recovery claims');
  const stateText = JSON.stringify(readdirSync(join(guard.store.stateDir, 'tasks', guard.store.key, 'plans')).map((n) => readFileSync(join(guard.store.stateDir, 'tasks', guard.store.key, 'plans', n), 'utf8')));
  assert.ok(!stateText.includes(fakeKey()));
});

test('sensitive paths like .env are never stored in objects even without regex-matching secret values', async (t) => {
  const { finishTask } = await import('./tasks/engine.mjs');
  const fx = makeRepo(t, { files: { '.env': 'APP_SECRET=plain_local_value_1\n' }, policy: { checkpoints: { history: true } } });
  startTask(fx.root, { name: 'Sensitive path', env });
  agentWrite(fx, '.env', 'APP_SECRET=plain_local_value_2\n');
  finishTask(fx.root, { env });
  const guard = guardOf(fx);
  const objectsDir = join(guard.store.stateDir, 'objects');
  if (existsSync(objectsDir)) {
    for (const bucket of readdirSync(objectsDir)) {
      for (const name of readdirSync(join(objectsDir, bucket))) {
        const raw = gunzipSync(readFileSync(join(objectsDir, bucket, name))).toString('utf8');
        assert.ok(!raw.includes('plain_local_value'), 'sensitive path bytes must never reach object store');
      }
    }
  }
});

test('corrupted baseline.json and corrupted pre-recovery objects are detected before recovery', async (t) => {
  const { buildRecoveryUndoPlan } = await import('./tasks/recovery.mjs');
  const fx = makeRepo(t);
  oneTask(fx);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  const applied = applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, env });
  const guard = guardOf(fx);
  // Corrupt the pre-recovery object saved for recovery-of-recovery and verify preview catches it.
  const journalPath = join(guard.store.stateDir, 'tasks', guard.store.key, 'recoveries', `${applied.recoveryId}.json`);
  const journal = JSON.parse(readFileSync(journalPath, 'utf8')).payload;
  const preObj = journal.items[0].preRecovery.object;
  writeFileSync(join(guard.store.stateDir, 'objects', preObj.slice(0, 2), `${preObj}.gz`), 'corrupted');
  const undoPlan = buildRecoveryUndoPlan(fx.root, { recoveryId: applied.recoveryId, env });
  assert.equal(undoPlan.items[0].status, 'CONFLICT');
  assert.equal(undoPlan.items[0].conflicts[0].code, 'CONFLICT_CORRUPTED_CHECKPOINT');

  // Corrupt baseline.json and verify computeLiveDelta refuses tampered baseline.
  const basePath = join(guard.store.stateDir, 'tasks', guard.store.key, 'task-001', 'baseline.json');
  const baseObj = JSON.parse(readFileSync(basePath, 'utf8'));
  baseObj.payload.branch = 'forged';
  writeFileSync(basePath, JSON.stringify(baseObj));
  assert.throws(() => computeLiveDelta(guard, getActiveTask(guard)), /Integrity digest mismatch/);
});

test('hard links and symbolic links are never followed by capture or recovery', (t) => {
  const fx = makeRepo(t, { files: { 'src/auth/target.ts': 'target\n' } });
  startTask(fx.root, { name: 'Links', env });
  linkSync(join(fx.root, 'src', 'auth', 'target.ts'), join(fx.root, 'src', 'auth', 'hard.ts'));
  agentWrite(fx, 'src/auth/hard.ts', 'changed through a hard link\n');
  const guard = guardOf(fx);
  assert.equal(getActiveTask(guard).files['src/auth/hard.ts'].baseline.kind, 'UNAVAILABLE');
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 3: 'agent' }));
  let symlinked = false;
  try {
    unlinkSync(join(fx.root, 'src', 'auth', 'login.ts'));
    symlinkSync(join(fx.root, 'README.md'), join(fx.root, 'src', 'auth', 'login.ts'));
    symlinked = true;
  } catch {
    t.diagnostic('symbolic links unavailable on this host; symlink branch skipped');
  }
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  if (symlinked) {
    const item = plan.items.find((i) => i.path === 'src/auth/login.ts');
    assert.equal(item.status, 'CONFLICT');
    assert.equal(item.conflicts[0].code, 'CONFLICT_UNSAFE_PATH');
  }
  assert.equal(plan.items.find((i) => i.path === 'src/auth/hard.ts').status, 'CONFLICT');
});

test('path traversal and unsafe write targets are refused before capture', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Traversal', env });
  const res = taskPreToolUse(fx.root, { tool: 'Write', paths: ['../outside.txt', 'C:/Windows/evil.txt', '.llmkit/tasks/x'] }, { env });
  assert.notEqual(res.decision, 'deny');
  assert.deepEqual(Object.keys(getActiveTask(guardOf(fx)).files), [], 'unsafe or internal targets are never captured');
  const hook = runHook('diff-pre-tool.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Write', cwd: fx.root, tool_input: { file_path: '../outside.txt', content: 'x' } });
  assert.equal(hook.status, 2);
});

test('concurrent recovery applications execute a plan at most once', async (t) => {
  const fx = makeRepo(t);
  oneTask(fx);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  const runApply = () =>
    new Promise((resolveP) => {
      const child = spawn(process.execPath, [taskCli, 'recovery', 'apply', plan.planId, '--confirm', plan.confirmToken, '--project', fx.root], { env });
      child.on('close', (code) => resolveP(code));
    });
  const codes = await Promise.all([runApply(), runApply(), runApply()]);
  assert.equal(codes.filter((c) => c === 0).length, 1, JSON.stringify(codes));
  assert.doesNotMatch(fx.read('src/auth/login.ts'), /agent change/);
});

test('checkpoint storage limits degrade to honest partial coverage', (t) => {
  const fx = makeRepo(t, { policy: { checkpoints: { maxFileBytes: 64, maxTaskBytes: 64 } } });
  startTask(fx.root, { name: 'Storage', env });
  agentWrite(fx, 'src/auth/login.ts', replaceLines(fx.read('src/auth/login.ts'), { 3: 'x' }));
  const guard = guardOf(fx);
  assert.equal(getActiveTask(guard).files['src/auth/login.ts'].baseline.kind, 'EXCLUDED_SIZE');
  assert.equal(computeLiveDelta(guard, getActiveTask(guard)).summary.coverage, 'UNAVAILABLE');
  writePolicy(fx.root, { checkpoints: { maxFileBytes: 64, maxTaskBytes: 64, captureFailure: 'block' } });
  const blocked = agentWrite(fx, 'src/auth/session.ts', 'y\n');
  assert.equal(blocked.decision, 'deny');
  assert.equal(blocked.violations[0].code, 'checkpoint-capture-failed');
});

test('unknown shell mutations are marked partial and never claimed recoverable; block policy denies them', (t) => {
  const fx = makeRepo(t);
  startTask(fx.root, { name: 'Shell', env });
  const pre = taskPreToolUse(fx.root, { tool: 'Bash', command: 'node scripts/codemod.js' }, { env });
  assert.equal(pre.decision, 'warn');
  fx.write('src/payments/checkout.ts', 'codemod output\n');
  const post = taskPostToolUse(fx.root, { tool: 'Bash', command: 'node scripts/codemod.js' }, { env });
  assert.match(post.notes[0], /without supported pre-write capture/);
  const guard = guardOf(fx);
  const entry = computeLiveDelta(guard, getActiveTask(guard)).files.find((e) => e.path === 'src/payments/checkout.ts');
  assert.equal(entry.attribution, 'OBSERVED_DURING_TASK');
  assert.equal(entry.coverage, 'UNAVAILABLE');
  const report = buildTaskReport(fx.root, { env });
  assert.equal(report.summary.coverage, 'UNAVAILABLE');
  assert.equal(report.activity.unknownShellMutations, 1);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  assert.equal(plan.items[0].conflicts[0].code, 'CONFLICT_MISSING_BASELINE');
  assert.equal(fx.read('src/payments/checkout.ts'), 'codemod output\n', 'no fallback to git reset or whole-tree restore');

  writePolicy(fx.root, { tasks: { unknownMutationPolicy: 'block' } });
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'sed -i s/a/b/ src/auth/login.ts' }, { env }).decision, 'deny');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'echo $(node -e "require(\'fs\').writeFileSync(\'a\',\'b\')")' }, { env }).decision, 'deny');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'echo `python evil.py`' }, { env }).decision, 'deny');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'npm test && rm src/auth/login.ts' }, { env }).decision, 'deny');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'npm test > src/auth/login.ts' }, { env }).decision, 'deny');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'git config user.name evil' }, { env }).decision, 'deny');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'git tag v9.9.9' }, { env }).decision, 'deny');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'git branch sneaky' }, { env }).decision, 'deny');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'git status && git diff --stat' }, { env }).decision, 'allow');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'git config --get user.name && git tag --list && git branch --list' }, { env }).decision, 'allow');
  assert.equal(taskPreToolUse(fx.root, { tool: 'Bash', command: 'npm test' }, { env }).decision, 'allow');
  const hook = runHook('diff-pre-tool.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: fx.root, tool_input: { command: 'python fix.py > out.txt' } });
  assert.equal(hook.status, 2);
});

test('strict micro task denies payment edits through the real hook and keeps developer changes intact', (t) => {
  const fx = makeRepo(t, { policy: { mode: 'strict' } });
  fx.write('src/auth/session.ts', fx.read('src/auth/session.ts') + 'developer WIP\n');
  startTask(fx.root, { name: 'One-line auth fix', profile: 'micro', scope: ['src/auth/login.ts'], env });
  const res = runHook('diff-pre-tool.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: fx.root, tool_input: { file_path: join(fx.root, 'src', 'payments', 'checkout.ts') } });
  assert.equal(res.status, 2);
  assert.match(res.stderr, /task-out-of-scope/);
  assert.match(fx.read('src/auth/session.ts'), /developer WIP/);
  const ok = runHook('diff-pre-tool.mjs', { hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: fx.root, tool_input: { file_path: join(fx.root, 'src', 'auth', 'login.ts') } });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(getActiveTask(guardOf(fx)).files['src/auth/login.ts'].baseline.kind, 'CONTENT');
});

test('case-insensitive filesystems refuse recreating a path that collides with an existing name', { skip: !['win32', 'darwin'].includes(process.platform) }, (t) => {
  const fx = makeRepo(t, { files: { 'src/auth/Old.ts': 'old\n' } });
  startTask(fx.root, { name: 'Collision', env });
  agentWrite(fx, 'src/auth/Old.ts', null, { tool: 'apply_patch' });
  writeFileSync(join(fx.root, 'src', 'auth', 'OLD.TS'), 'someone else\n');
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', files: ['src/auth/Old.ts'], env });
  assert.equal(plan.items[0].status, 'CONFLICT');
  assert.ok(['CONFLICT_RENAME_COLLISION', 'CONFLICT_FILE_REPLACED'].includes(plan.items[0].conflicts[0].code), plan.items[0].conflicts[0].code);
  assert.equal(statSync(join(fx.root, 'src', 'auth', 'OLD.TS')).size, 'someone else\n'.length);
});

test('case-insensitive filesystems canonicalize mismatched casing on edits instead of duplicating paths', { skip: !['win32', 'darwin'].includes(process.platform) }, (t) => {
  const fx = makeRepo(t);
  const original = fx.read('src/auth/login.ts');
  startTask(fx.root, { name: 'Case norm', scope: ['src/auth/**'], env });
  // Edit passes mismatched casing ("Login.ts") for existing on-disk "login.ts".
  agentWrite(fx, 'src/auth/Login.ts', replaceLines(original, { 3: 'edited with different casing' }));
  const delta = computeLiveDelta(guardOf(fx), getActiveTask(guardOf(fx)));
  assert.deepEqual(delta.files.filter((e) => e.netChange).map((e) => e.path), ['src/auth/login.ts']);
  assert.equal(delta.summary.coverage, 'COMPLETE_FOR_SUPPORTED_TARGETS');
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
  assert.equal(plan.items[0].status, 'ELIGIBLE');
  applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, env });
  assert.equal(fx.read('src/auth/login.ts'), original);
});

test('relative apply_patch paths from a subdirectory cwd resolve inside the subdirectory and respect scope', (t) => {
  const fx = makeRepo(t, { policy: { mode: 'strict' } });
  startTask(fx.root, { name: 'Subdir patch', scope: ['src/auth/**'], env });
  const denied = runHook('codex-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'apply_patch',
    cwd: join(fx.root, 'src', 'payments'),
    tool_input: { command: '*** Begin Patch\n*** Update File: checkout.ts\n@@\n-checkout 1\n+hacked\n*** End Patch' },
  });
  assert.equal(JSON.parse(denied.stdout).hookSpecificOutput.permissionDecision, 'deny');
  const allowed = runHook('codex-pre-tool.mjs', {
    hook_event_name: 'PreToolUse',
    tool_name: 'apply_patch',
    tool_use_id: 'sub-1',
    cwd: join(fx.root, 'src', 'auth'),
    tool_input: { command: '*** Begin Patch\n*** Update File: login.ts\n@@\n-login 1\n+login fixed\n*** End Patch' },
  });
  assert.equal(allowed.stdout.trim(), '', 'in-scope subdirectory patch must be allowed');
  assert.equal(getActiveTask(guardOf(fx)).files['src/auth/login.ts']?.baseline?.kind, 'CONTENT');
});

test('external state dir and HMAC secret protect task state even against SHA-256 recomputation', async (t) => {
  const { finishTask } = await import('./tasks/engine.mjs');
  const fx = makeRepo(t);
  const extState = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'llmkit-ext-')));
  t.after(() => removeDirSync(extState));
  const secret = 'local-hmac-test-key-' + Date.now();
  const extEnv = { ...env, LLMKIT_DIFF_STATE_DIR: extState, LLMKIT_DIFF_SECRET: secret };
  const original = fx.read('src/auth/login.ts');

  startTask(fx.root, { name: 'External HMAC', externalStateDir: extState, secret, env: extEnv });
  assert.equal(existsSync(join(fx.root, '.llmkit', 'tasks')), false, 'task state must stay outside repo');
  taskPreToolUse(fx.root, { tool: 'Edit', paths: ['src/auth/login.ts'], hookEventId: 'h1' }, { externalStateDir: extState, secret, env: extEnv });
  fx.write('src/auth/login.ts', replaceLines(original, { 4: 'hmac edit' }));
  taskPostToolUse(fx.root, { tool: 'Edit', paths: ['src/auth/login.ts'], hookEventId: 'h1' }, { externalStateDir: extState, secret, env: extEnv });

  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', externalStateDir: extState, secret, env: extEnv });
  applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, externalStateDir: extState, secret, env: extEnv });
  assert.equal(fx.read('src/auth/login.ts'), original);
  finishTask(fx.root, { externalStateDir: extState, secret, env: extEnv });

  // Forge task.json with a freshly recomputed SHA-256 digest (without knowing the HMAC key) -> MUST fail!
  const guard = loadTaskGuard(fx.root, { externalStateDir: extState, secret, env: extEnv });
  const taskFile = join(extState, 'tasks', guard.store.key, 'task-001', 'task.json');
  const doc = JSON.parse(readFileSync(taskFile, 'utf8'));
  doc.payload.name = 'forged with valid sha256';
  doc.integrity.digest = digestObject({ version: doc.version, kind: doc.kind, payload: doc.payload });
  writeFileSync(taskFile, JSON.stringify(doc));
  assert.throws(() => buildTaskReport(fx.root, { taskId: 'task-001', externalStateDir: extState, secret, env: extEnv }), /HMAC signature mismatch/);
});
