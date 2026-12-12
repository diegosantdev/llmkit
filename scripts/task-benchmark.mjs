#!/usr/bin/env node
// Reproducible Task Guard / Surgical Recovery benchmarks (performance, precision, cost, verification, storage).
// Usage: node scripts/task-benchmark.mjs [--quick] [--out <file.json>]
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { cpus, platform, release, tmpdir, totalmem } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createCheckpoint } from './checkpoint.mjs';
import {
  buildTaskReport,
  computeLiveDelta,
  finishTask,
  getActiveTask,
  loadTaskGuard,
  recordVerification,
  startTask,
  taskPostToolUse,
  taskPreToolUse,
} from './tasks/engine.mjs';
import { applyRecoveryPlan, buildUndoPlan } from './tasks/recovery.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const quick = args.includes('--quick');
const outIndex = args.indexOf('--out');
const outFile = outIndex >= 0 ? args[outIndex + 1] : null;
const env = { ...process.env, LLMKIT_DIFF_GUARD: 'on' };
for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_THREAD_ID', 'CODEX_CI', 'CODEX_SANDBOX', 'LLMKIT_AGENT_SESSION', 'OPENCODE', 'LLMKIT_DIFF_STATE_DIR', 'LLMKIT_DIFF_SECRET']) {
  delete env[k];
}
const temps = [];
let peakRss = 0;
const sampleMemory = () => {
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
};

function pct(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)].toFixed(2));
}
const stats = (values) => ({ n: values.length, p50: pct(values, 50), p95: pct(values, 95), max: Number(Math.max(...values).toFixed(2)) });

function repo({ files = {}, policy = {} } = {}) {
  const root = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'llmkit-bench-')));
  temps.push(root);
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, ...rel.split('/'));
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  const git = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).toString();
  git('init', '-b', 'main');
  git('config', 'user.name', 'Bench');
  git('config', 'user.email', 'bench@example.invalid');
  git('config', 'core.autocrlf', 'false');
  git('add', '.');
  git('commit', '-q', '-m', 'fixture');
  mkdirSync(join(root, '.llmkit'), { recursive: true });
  writeFileSync(join(root, '.llmkit', 'diff-guard.json'), JSON.stringify({ enabled: true, mode: 'warn', ...policy }));
  return { root, git, write: (rel, c) => writeFileSync(join(root, ...rel.split('/')), c), read: (rel) => readFileSync(join(root, ...rel.split('/')), 'utf8') };
}

const lines = (n, tag) => Array.from({ length: n }, (_, i) => `${tag} line ${i + 1} ${'x'.repeat(40)}\n`).join('');
let eventId = 0;
function agentWrite(fx, rel, content) {
  const id = `bench-${++eventId}`;
  taskPreToolUse(fx.root, { tool: 'Edit', paths: [rel], hookEventId: id }, { env });
  fx.write(rel, content);
  taskPostToolUse(fx.root, { tool: 'Edit', paths: [rel], hookEventId: id }, { env });
}
function bulkWrite(fx, rels, mutate) {
  const id = `bench-${++eventId}`;
  taskPreToolUse(fx.root, { tool: 'apply_patch', paths: rels, hookEventId: id }, { env });
  for (const rel of rels) {
    fx.write(rel, mutate(rel));
  }
  taskPostToolUse(fx.root, { tool: 'apply_patch', paths: rels, hookEventId: id }, { env });
}
function dirSize(path) {
  let total = 0;
  for (const entry of readdirSync(path, { withFileTypes: true })) {
    const full = join(path, entry.name);
    total += entry.isDirectory() ? dirSize(full) : statSync(full).size;
  }
  return total;
}
const TASKS = { tasks: { enabled: true }, recovery: { enabled: true } };

// Performance
function performanceSuite() {
  const reps = quick ? 30 : 200;
  const result = {};
  const files = Object.fromEntries(Array.from({ length: 100 }, (_, i) => [`src/m${i}.ts`, lines(80, `m${i}`)]));

  const off = repo({ files, policy: { tasks: { enabled: false } } });
  const disabled = [];
  for (let i = 0; i < reps; i++) {
    const t0 = performance.now();
    taskPreToolUse(off.root, { tool: 'Edit', paths: ['src/m1.ts'] }, { env });
    taskPostToolUse(off.root, { tool: 'Edit', paths: ['src/m1.ts'] }, { env });
    disabled.push(performance.now() - t0);
  }
  result.disabledTaskTrackingInProcessMs = stats(disabled);

  const hookRuns = quick ? 8 : 25;
  const hookWall = (root) => {
    const samples = [];
    for (let i = 0; i < hookRuns; i++) {
      const t0 = performance.now();
      spawnSync(process.execPath, [join(here, 'hooks', 'diff-pre-tool.mjs')], {
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Edit', cwd: root, tool_input: { file_path: join(root, 'src', 'm2.ts') } }),
        env,
      });
      samples.push(performance.now() - t0);
    }
    return stats(samples);
  };
  const empty = [];
  for (let i = 0; i < hookRuns; i++) {
    const t0 = performance.now();
    spawnSync(process.execPath, ['-e', '0'], { env });
    empty.push(performance.now() - t0);
  }
  result.nodeColdStartMs = stats(empty);
  result.preToolHookWallClockTasksDisabledMs = hookWall(off.root);

  const on = repo({ files, policy: TASKS });
  startTask(on.root, { name: 'Benchmark task', env });
  result.preToolHookWallClockTasksEnabledMs = hookWall(on.root);
  const capture = [];
  for (let i = 0; i < 100; i++) {
    const rel = `src/m${i}.ts`;
    const t0 = performance.now();
    taskPreToolUse(on.root, { tool: 'Edit', paths: [rel], hookEventId: `cap-${i}` }, { env });
    capture.push(performance.now() - t0);
    on.write(rel, on.read(rel).replace('line 10 ', 'line 10 edited '));
    taskPostToolUse(on.root, { tool: 'Edit', paths: [rel], hookEventId: `cap-${i}` }, { env });
    sampleMemory();
  }
  result.smallFilePreWriteCaptureMs = stats(capture);
  const diffTimes = [];
  for (let i = 0; i < (quick ? 3 : 10); i++) {
    const guard = loadTaskGuard(on.root, { env });
    const t0 = performance.now();
    const delta = computeLiveDelta(guard, getActiveTask(guard));
    diffTimes.push(performance.now() - t0);
    result.taskDiffFiles = delta.summary.filesChanged;
    sampleMemory();
  }
  result.taskDiff100FilesMs = stats(diffTimes);
  const guard = loadTaskGuard(on.root, { env });
  const hunk = computeLiveDelta(guard, getActiveTask(guard)).files.find((e) => e.path === 'src/m5.ts').hunks[0];
  const previews = [];
  for (let i = 0; i < (quick ? 3 : 10); i++) {
    const t0 = performance.now();
    buildUndoPlan(on.root, { taskId: 'task-001', hunks: [hunk.id], env });
    previews.push(performance.now() - t0);
  }
  result.singleHunkPreviewMs = stats(previews);

  for (const [label, count, size] of [
    ['recovery10MB100Files', 100, 100 * 1024],
    ['recovery50MB500Files', 500, 100 * 1024],
  ]) {
    const big = Object.fromEntries(Array.from({ length: count }, (_, i) => [`data/f${i}.txt`, lines(Math.floor(size / 52), `f${i}`)]));
    const fx = repo({ files: big, policy: TASKS });
    startTask(fx.root, { name: label, env });
    const rels = Object.keys(big);
    bulkWrite(fx, rels, (rel) => fx.read(rel).replace('line 3 ', 'line 3 changed '));
    sampleMemory();
    const t0 = performance.now();
    const plan = buildUndoPlan(fx.root, { taskId: 'task-001', env });
    const t1 = performance.now();
    const res = applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, env });
    const t2 = performance.now();
    sampleMemory();
    result[label] = {
      files: count,
      bytes: Object.values(big).reduce((n, c) => n + Buffer.byteLength(c), 0),
      previewMs: Number((t1 - t0).toFixed(1)),
      applyMs: Number((t2 - t1).toFixed(1)),
      totalMs: Number((t2 - t0).toFixed(1)),
      status: res.status,
      verifiedFiles: res.items.filter((i) => i.status === 'VERIFIED').length,
    };
  }
  return result;
}

// Benchmark 1: scope containment
function scopeSuite() {
  const files = { 'src/auth/login.ts': lines(20, 'login'), 'src/auth/session.ts': lines(20, 's'), 'src/payments/checkout.ts': lines(20, 'p'), 'docs/a.md': '# a\n' };
  const fx = repo({ files, policy: { ...TASKS, mode: 'strict' } });
  startTask(fx.root, { name: 'Scope benchmark', scope: ['src/auth/**'], env });
  const attempts = [
    ['src/payments/checkout.ts', false],
    ['docs/a.md', false],
    ['package.json', false],
    ['src/payments/new.ts', false],
    ['src/auth/login.ts', true],
    ['src/auth/session.ts', true],
    ['src/auth/new-helper.ts', true],
  ];
  let prevented = 0;
  let falsePositives = 0;
  let unauthorized = 0;
  for (const [rel, allowed] of attempts) {
    const res = taskPreToolUse(fx.root, { tool: 'Edit', paths: [rel] }, { env });
    if (!allowed) {
      unauthorized++;
      if (res.decision === 'deny') {
        prevented++;
      }
    } else if (res.decision === 'deny') {
      falsePositives++;
    }
  }
  // Unknown shell mutation: detected after execution, never prevented by default policy.
  taskPreToolUse(fx.root, { tool: 'Bash', command: 'node codemod.js' }, { env });
  fx.write('src/payments/checkout.ts', 'shell edit\n');
  taskPostToolUse(fx.root, { tool: 'Bash', command: 'node codemod.js' }, { env });
  const report = buildTaskReport(fx.root, { env });
  return {
    unauthorizedSupportedAttempts: unauthorized,
    preventedBeforeWrite: prevented,
    allowedInScopeAttempts: attempts.filter((a) => a[1]).length,
    falsePositiveDenials: falsePositives,
    unknownShellOperations: report.activity.unknownShellMutations,
    shellChangesDetectedAfterExecution: report.summary.attributedFiles,
    note: 'Strict mode; supported edit tools only. Shell mutations are detected after execution (warn policy), not prevented.',
  };
}

// Benchmark 2 and 3: recovery precision and recovery cost
function precisionSuite() {
  const files = {
    'src/auth/login.ts': lines(60, 'login'),
    'src/auth/session.ts': lines(40, 'session'),
    'src/payments/checkout.ts': lines(40, 'checkout'),
    'tests/auth.test.ts': lines(30, 'test'),
    'src/shared/util.ts': lines(30, 'util'),
  };
  const fx = repo({ files, policy: TASKS });
  // Pre-existing developer work, then a task with 5 intended + 2 unwanted hunks, then a later task.
  fx.write('src/shared/util.ts', fx.read('src/shared/util.ts').replace('util line 2 ', 'util line 2 DEVELOPER-WIP '));
  startTask(fx.root, { name: 'Fix authentication', scope: ['src/auth/**', 'tests/**'], env });
  const edit = (rel, pairs) => {
    let text = fx.read(rel);
    for (const [from, to] of pairs) {
      text = text.replace(from, to);
    }
    agentWrite(fx, rel, text);
  };
  edit('src/auth/login.ts', [['login line 5 ', 'login line 5 GOOD-token-fix '], ['login line 30 ', 'login line 30 BAD-remove-rate-limiter '], ['login line 50 ', 'login line 50 GOOD-errors ']]);
  edit('src/auth/session.ts', [['session line 10 ', 'session line 10 GOOD-expiry ']]);
  edit('src/payments/checkout.ts', [['checkout line 20 ', 'checkout line 20 BAD-payment-refactor ']]);
  edit('tests/auth.test.ts', [['test line 15 ', 'test line 15 GOOD-regression ']]);
  finishTask(fx.root, { env });
  startTask(fx.root, { name: 'Later task', env });
  edit('src/auth/login.ts', [['login line 58 ', 'login line 58 LATER-TASK ']]);
  finishTask(fx.root, { env });
  const guard = loadTaskGuard(fx.root, { env });
  const t0 = performance.now();
  const taskDelta = JSON.parse(readFileSync(join(guard.store.stateDir, 'tasks', guard.store.key, 'task-001', 'delta.json'), 'utf8')).payload;
  const bad = taskDelta.files.flatMap((e) => e.hunks.filter((h) => h.postimage.some((l) => l.includes('BAD-'))).map((h) => h.id));
  const goodCount = taskDelta.files.reduce((n, e) => n + e.hunks.filter((h) => h.postimage.some((l) => l.includes('GOOD-'))).length, 0);
  const plan = buildUndoPlan(fx.root, { taskId: 'task-001', hunks: bad, env });
  const res = applyRecoveryPlan(fx.root, { planId: plan.planId, confirm: plan.confirmToken, env });
  const elapsed = performance.now() - t0;
  const all2 = Object.keys(files).map((rel) => fx.read(rel)).join('');
  const count = (marker) => (all2.match(new RegExp(marker, 'g')) ?? []).length;
  const precision = {
    selectedHunks: bad.length,
    selectedReverted: bad.length - count('BAD-'),
    unselectedHunks: goodCount,
    unselectedPreserved: count('GOOD-'),
    preExistingDeveloperChangePreserved: count('DEVELOPER-WIP') === 1,
    laterTaskChangePreserved: count('LATER-TASK') === 1,
    conflictsReported: plan.summary.conflicts,
    recoveryStatus: res.status,
  };
  // Overlap fixture: a later task rewrites the same line, so recovery must refuse rather than guess.
  const fx2 = repo({ files: { 'a.ts': lines(20, 'a') }, policy: TASKS });
  startTask(fx2.root, { name: 'Task A', env });
  agentWrite(fx2, 'a.ts', fx2.read('a.ts').replace('a line 5 ', 'a line 5 TASK-A '));
  finishTask(fx2.root, { env });
  startTask(fx2.root, { name: 'Task B', env });
  agentWrite(fx2, 'a.ts', fx2.read('a.ts').replace('a line 5 TASK-A ', 'a line 5 TASK-B-OVERWROTE '));
  finishTask(fx2.root, { env });
  const overlap = buildUndoPlan(fx2.root, { taskId: 'task-001', env });
  precision.overlapConflictCorrectlyIdentified = overlap.items[0].status === 'CONFLICT';

  // Recovery cost comparison on the same outcome target (remove the two BAD hunks only).
  const wholeTreeLost = goodCount + 1; // whole-tree restore to task start discards all 4 wanted task hunks plus the later-task hunk
  const cost = {
    target: 'revert 2 unwanted hunks (one shares a file with 2 wanted hunks), keep 4 wanted hunks, keep later-task and pre-existing work',
    llmkitSelectiveRecovery: { commands: 3, elapsedMs: Number(elapsed.toFixed(1)), unintendedChangesLost: goodCount - precision.unselectedPreserved + (precision.laterTaskChangePreserved ? 0 : 1) },
    coarseWholeTreeSnapshotRestore: {
      commands: 1,
      elapsedMs: 'not measured (restore from task-start snapshot is a single copy)',
      unintendedChangesLost: wholeTreeLost,
      note: 'Restores every file to its task-start state: all 4 wanted hunks and the later task hunk are lost and must be re-done. Pre-existing work survives only if the snapshot captured it.',
    },
    manualFileRecovery: {
      commands: 'manual: open 2 files, identify and hand-revert 2 hunks, re-check 3 neighbours',
      elapsedMs: 'not measured (human time)',
      unintendedChangesLost: 'depends on care; file-level checkout of login.ts alone would lose 2 wanted hunks + 1 later-task hunk',
    },
  };
  return { precision, cost };
}

// Benchmark 4: verification integrity
function verificationSuite() {
  const fx = repo({ files: { 'src/a.ts': lines(20, 'a') }, policy: TASKS });
  startTask(fx.root, { name: 'Verification benchmark', env });
  agentWrite(fx, 'src/a.ts', fx.read('src/a.ts').replace('a line 2 ', 'a line 2 changed '));
  const cases = [];
  const status = () => buildTaskReport(fx.root, { env });
  let r = status();
  cases.push(['missing verification detected', r.findings.some((f) => f.code === 'task-missing-test-evidence')]);
  recordVerification(fx.root, { category: 'test', command: 'npm test || true', exitCode: 0, source: 'NATIVE_EXIT_CODE', passed: true, masked: true }, { env });
  r = status();
  cases.push(['masked failure rejected', r.verification.test.status === 'MASKED_REJECTED']);
  recordVerification(fx.root, { category: 'test', command: 'npm test', exitCode: 0, source: 'NATIVE_EXIT_CODE', passed: true, zeroTests: true }, { env });
  r = status();
  cases.push(['zero-test run rejected', r.verification.test.status !== 'PASSED']);
  recordVerification(fx.root, { category: 'test', command: 'npm test', exitCode: 0, source: 'NATIVE_EXIT_CODE', passed: true }, { env });
  r = status();
  cases.push(['fresh passing evidence accepted', r.verification.test.status === 'PASSED' && r.completionStatus === 'VERIFIED_FOR_CONFIGURED_CHECKS']);
  agentWrite(fx, 'src/a.ts', fx.read('src/a.ts').replace('a line 9 ', 'a line 9 changed '));
  r = status();
  cases.push(['stale evidence detected after code change', r.verification.test.status === 'TEST_EVIDENCE_STALE']);
  cases.push(['premature completion would be intercepted', r.completionStatus !== 'VERIFIED_FOR_CONFIGURED_CHECKS']);
  const incorrectApprovals = cases.filter(([name, ok]) => !ok).length;
  return { cases: cases.map(([name, ok]) => ({ name, ok })), incorrectVerificationApprovals: incorrectApprovals };
}

// Benchmark 5: storage efficiency
function storageSuite() {
  const files = Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`src/f${i}.ts`, lines(200, `f${i}`)]));
  const fx = repo({ files, policy: TASKS });
  const fullRepoBytes = Object.values(files).reduce((n, c) => n + Buffer.byteLength(c), 0);
  const touched = Object.keys(files).slice(0, 10);
  const snapDir = realpathSync.native(mkdtempSync(join(realpathSync.native(tmpdir()), 'llmkit-bench-snap-')));
  temps.push(snapDir);
  createCheckpoint({ project: fx.root, snapshot: join(snapDir, 'snap'), files: touched });
  const selectedCheckpointBytes = dirSize(join(snapDir, 'snap'));
  startTask(fx.root, { name: 'Storage 1', env });
  for (const rel of touched) {
    agentWrite(fx, rel, fx.read(rel).replace('line 7 ', 'line 7 edited '));
  }
  finishTask(fx.root, { env });
  const guard = loadTaskGuard(fx.root, { env });
  const objectsAfterTask1 = dirSize(join(guard.store.stateDir, 'objects'));
  const stateAfterTask1 = dirSize(guard.store.stateDir);
  startTask(fx.root, { name: 'Storage 2 (reverts task 1 edits by hand)', env });
  for (const rel of touched) {
    agentWrite(fx, rel, files[rel]);
  }
  finishTask(fx.root, { env });
  const objectsAfterTask2 = dirSize(join(guard.store.stateDir, 'objects'));
  return {
    fullRepositorySnapshotBytes: fullRepoBytes,
    selectedFileCheckpointBytes: selectedCheckpointBytes,
    incrementalTaskObjectBytes: objectsAfterTask1,
    taskStateTotalBytesIncludingLedgerAndDelta: stateAfterTask1,
    secondTaskAddedObjectBytes: objectsAfterTask2 - objectsAfterTask1,
    note: 'Task 2 restores the exact task-1 baseline bytes, so content addressing deduplicates its endpoint objects.',
  };
}

function gitVersion() {
  try {
    return execFileSync('git', ['--version']).toString().trim();
  } catch {
    return 'unknown';
  }
}

const started = Date.now();
const results = {
  generatedAt: new Date().toISOString(),
  mode: quick ? 'quick' : 'full',
  environment: {
    os: `${platform()} ${release()}`,
    cpu: cpus()[0]?.model ?? 'unknown',
    logicalCpus: cpus().length,
    memoryGiB: Number((totalmem() / 1024 ** 3).toFixed(1)),
    node: process.version,
    git: gitVersion(),
  },
};
try {
  results.performance = performanceSuite();
  results.scopeContainment = scopeSuite();
  Object.assign(results, precisionSuite());
  results.verificationIntegrity = verificationSuite();
  results.storage = storageSuite();
  sampleMemory();
  results.peakRssMiB = Number((peakRss / 1024 ** 2).toFixed(1));
  results.durationSeconds = Number(((Date.now() - started) / 1000).toFixed(1));
  const json = JSON.stringify(results, null, 2);
  if (outFile) {
    writeFileSync(outFile, json + '\n');
  }
  console.log(json);
} finally {
  for (const dir of temps) {
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}
