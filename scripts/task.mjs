#!/usr/bin/env node
// llmkit-task CLI: explicit task boundaries, task-level diff, surgical recovery and verification.
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveExternalStateDir, resolveSecret } from './diff-guard.mjs';
import { normalizePosixPath } from './diff-guard/policy.mjs';
import { safeProjectRoot } from './diff-guard/store.mjs';
import {
  TaskError,
  approveScopeExpansion,
  buildTaskReport,
  finishTask,
  listTasks,
  loadTaskDelta,
  loadTaskGuard,
  redactText,
  requestScopeExpansion,
  resolveTaskId,
  runVerification,
  showTask,
  startTask,
} from './tasks/engine.mjs';
import { applyRecoveryPlan, buildRecoveryUndoPlan, buildUndoPlan, recoveryHistory, showPlan, showRecovery } from './tasks/recovery.mjs';
import { loadTask } from './tasks/store.mjs';

export const EXIT = Object.freeze({
  SUCCESS: 0,
  POLICY_VIOLATION: 1,
  INVALID_INPUT: 2,
  CONFLICT: 3,
  UNSUPPORTED: 4,
  PARTIAL_RECOVERY: 5,
  INTERNAL_FAILURE: 6,
});

export const usage = [
  'Usage: llmkit-task <command> [--project <dir>] [--state-dir <ext-dir>] [--json]',
  '',
  'Task boundaries (developer):',
  '  start --name "<task>" [--profile micro|standard|refactor] [--scope <glob> ...]',
  '  finish                         end the active task and freeze its immutable delta',
  '  abandon --reason "<text>"      end the active task without asserting completion',
  '',
  'Inspection (read-only):',
  '  status | list | show [<task-id>] | report [<task-id>]',
  '  diff [<task-id>] [--stat] [--file <path>]',
  '  review [<task-id>] [--select <hunk-id>[,<hunk-id>...]]   interactive when run in a terminal',
  '',
  'Verification:',
  '  verify [<task-id>] [--command "<test command>"] [--only test,build,lint,typecheck]',
  '',
  'Recovery (previews never modify files):',
  '  undo <task-id> [--file <path> ...] [--hunk <id> ...] [--operation <op-id>] [--outside-scope] [--dry-run]',
  '  recovery show-plan <plan-id>',
  '  recovery apply <plan-id> --confirm <token> [--approve-deletions] [--accept-unpreserved]   (developer only)',
  '  recovery history [<task-id>] | recovery show <recovery-id> | recovery undo <recovery-id> [--dry-run]',
  '',
  'Scope:',
  '  scope request --path <glob> ... [--max-files N] [--max-lines N] --reason "<text>"',
  '  scope approve <request-id> --confirm <token>                                            (developer only)',
  '',
  'Exit codes: 0 success, 1 policy violation/authorization refused, 2 invalid input, 3 conflict,',
  '            4 unsupported capability, 5 partial recovery, 6 internal or integrity failure.',
].join('\n');

const COMMANDS = ['start', 'status', 'list', 'show', 'diff', 'review', 'verify', 'finish', 'abandon', 'report', 'undo', 'recovery', 'scope'];
const VALUE_FLAGS = ['--project', '--state-dir', '--name', '--profile', '--scope', '--file', '--hunk', '--operation', '--confirm', '--reason', '--command', '--only', '--select', '--path', '--max-files', '--max-lines'];
const MULTI = new Set(['--scope', '--file', '--hunk', '--path']);
const BOOL_FLAGS = ['--json', '--stat', '--dry-run', '--outside-scope', '--approve-deletions', '--accept-unpreserved', '--no-interactive'];

export function parseArgs(args) {
  const [command, ...rest] = args;
  if (!command || command === '--help' || command === '-h') {
    return { help: true };
  }
  if (!COMMANDS.includes(command)) {
    throw new TaskError('INVALID_INPUT', `Unknown command "${command}". Expected one of: ${COMMANDS.join(', ')}`);
  }
  const opts = { command, positionals: [], flags: {} };
  for (const flag of MULTI) {
    opts.flags[flag.slice(2)] = [];
  }
  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (BOOL_FLAGS.includes(arg)) {
      opts.flags[arg.slice(2)] = true;
    } else if (VALUE_FLAGS.includes(arg)) {
      const value = rest[++i];
      if (value === undefined || (value.startsWith('--') && arg !== '--command')) {
        throw new TaskError('INVALID_INPUT', `${arg} requires a value`);
      }
      const key = arg.slice(2);
      if (MULTI.has(arg)) {
        opts.flags[key].push(value);
      } else {
        if (opts.flags[key] !== undefined) {
          throw new TaskError('INVALID_INPUT', `Duplicate option ${arg}`);
        }
        opts.flags[key] = value;
      }
    } else if (arg.startsWith('--')) {
      throw new TaskError('INVALID_INPUT', `Unknown option: ${arg}`);
    } else {
      opts.positionals.push(arg);
    }
  }
  return opts;
}

function exitFor(error) {
  switch (error?.code) {
    case 'AUTHORIZATION_REFUSED':
    case 'POLICY_VIOLATION':
      return EXIT.POLICY_VIOLATION;
    case 'INVALID_INPUT':
      return EXIT.INVALID_INPUT;
    case 'CONFLICT':
    case 'TASK_ALREADY_ACTIVE':
      return EXIT.CONFLICT;
    case 'UNSUPPORTED':
      return EXIT.UNSUPPORTED;
    case undefined:
      // Plain validation errors (bad glob, unsafe project path) are input errors; programming faults are internal.
      return error instanceof TypeError || error instanceof RangeError || error instanceof ReferenceError ? EXIT.INTERNAL_FAILURE : EXIT.INVALID_INPUT;
    default:
      return EXIT.INTERNAL_FAILURE;
  }
}

const out = (lines) => console.log(Array.isArray(lines) ? lines.join('\n') : lines);

function formatDiff(delta, task, { stat = false } = {}) {
  const lines = [];
  const s = delta.summary;
  lines.push(`TASK ${task.id}: ${task.name} [${task.status}${delta.kind === 'live' ? ', live delta' : ', immutable delta'}]`);
  lines.push(
    `Files changed: ${s.filesChanged} (attributed ${s.attributedFiles}, unattributed ${s.unattributedFiles.length}) | +${s.added} / -${s.removed} | hunks ${s.hunks} | coverage ${s.coverage}`,
  );
  if (s.outsideScope.length) {
    lines.push(`Outside task scope: ${s.outsideScope.join(', ')}`);
  }
  if (s.protectedPaths.length) {
    lines.push(`Protected paths: ${s.protectedPaths.join(', ')}`);
  }
  for (const [label, list] of [
    ['Dependency changes', s.dependencyChanges],
    ['Configuration changes', s.configChanges],
    ['Test changes', s.testChanges],
    ['Unknown/unattributed', s.unattributedFiles],
  ]) {
    if (list.length) {
      lines.push(`${label}: ${list.join(', ')}`);
    }
  }
  let n = 0;
  for (const e of delta.files.filter((x) => x.netChange)) {
    const flags = [e.kind, e.attribution ?? 'unattributed', e.inScope ? 'in scope' : 'OUTSIDE SCOPE', `coverage ${e.coverage}`];
    if (e.renamedFrom) {
      flags.push(`renamed from ${e.renamedFrom}`);
    }
    if (e.renamedTo) {
      flags.push(`renamed to ${e.renamedTo}`);
    }
    lines.push('');
    lines.push(`${e.path}  +${e.added} -${e.removed}  [${flags.join('; ')}]`);
    if (!e.textual) {
      lines.push(`    ${e.textReason ?? 'no textual delta'}`);
    }
    for (const h of e.hunks) {
      n++;
      const oldRange = `${h.oldStart + 1},${h.oldCount}`;
      const newRange = `${h.newStart + 1},${h.newCount}`;
      lines.push(`  [${n}] ${h.id}  lines -${oldRange} +${newRange}  (+${h.newCount} / -${h.oldCount})`);
      if (!stat) {
        const show = (prefix, arr) =>
          arr.slice(0, 6).forEach((l) => lines.push(`      ${prefix}${redactText(l.replace(/\r?\n$/, ''), 160)}`));
        show('-', h.preimage);
        if (h.preimage.length > 6) {
          lines.push(`      ... ${h.preimage.length - 6} more removed line(s)`);
        }
        show('+', h.postimage);
        if (h.postimage.length > 6) {
          lines.push(`      ... ${h.postimage.length - 6} more added line(s)`);
        }
      }
    }
  }
  return lines;
}

function formatPlan(plan) {
  const lines = [];
  lines.push(`RECOVERY PREVIEW ${plan.planId} (${plan.kind}) for ${plan.taskId}: ${plan.taskName}`);
  lines.push('No files were modified.');
  for (const item of plan.items) {
    lines.push(` - ${item.path}: ${item.status}${item.action ? ` -> ${item.action}` : ''}`);
    if (item.selectedHunks.length && item.recipe === 'hunks') {
      lines.push(`     revert hunks: ${item.selectedHunks.join(', ')}`);
    }
    for (const s of item.skippedHunks) {
      lines.push(`     skip ${s.id}: ${s.code} (${s.detail})`);
    }
    for (const c of item.conflicts) {
      lines.push(`     ${c.code}: ${c.detail}`);
    }
    for (const w of item.warnings) {
      lines.push(`     warning ${w.code}: ${w.detail}`);
    }
    if (item.requiresDeletionApproval) {
      lines.push('     requires --approve-deletions (removes a file created by the task)');
    }
  }
  for (const x of plan.excluded ?? []) {
    lines.push(` - ${x.path}: EXCLUDED (${x.reason})`);
  }
  const s = plan.summary;
  lines.push(`Eligible files: ${s.eligible} | partial: ${s.partial} | conflicts: ${s.conflicts} | unsupported: ${s.unsupported} | no-op: ${s.noop}`);
  lines.push(`Hunks to revert: ${s.hunksToRevert} | skipped hunks: ${s.skippedHunks} | dependency warnings: ${s.dependencyWarnings}`);
  if (s.eligible > 0) {
    lines.push(`Authorize (developer, outside the agent): llmkit-task recovery apply ${plan.planId} --confirm ${plan.confirmToken}${plan.requiresDeletionApproval ? ' --approve-deletions' : ''}`);
    lines.push('After recovery, previous verification becomes stale; run `llmkit-task verify`.');
  }
  return lines;
}

function formatReport(r) {
  const v = r.verification;
  const lines = [
    'LLMKIT TASK REPORT',
    '',
    `Task: ${r.taskId} (${r.name})`,
    `Session: ${r.sessionId ?? 'none'}`,
    `Profile: ${r.profile}`,
    `Lifecycle: ${r.status}${r.finishedAt ? ` (finished ${r.finishedAt})` : ''}`,
    '',
    'Scope',
    `  Authorized patterns:   ${r.scope.include.length ? r.scope.include.join(', ') : 'unrestricted'}`,
    `  Changed files:         ${r.summary.filesChanged} (attributed ${r.summary.attributedFiles})`,
    `  Outside scope:         ${r.summary.outsideScope.length}`,
    `  Unattributed changes:  ${r.summary.unattributedFiles.length}`,
    '',
    'Task diff',
    `  Diff review:           ${r.summary.filesChanged} file(s) / ${r.summary.changedLines} changed line(s)`,
    `  Added lines:           ${r.summary.added}`,
    `  Removed lines:         ${r.summary.removed}`,
    `  Changed hunks:         ${r.summary.hunks}`,
    `  Budget:                ${r.summary.attributedFiles}/${r.budget.maxChangedFiles} files, ${r.summary.changedLines}/${r.budget.maxChangedLines} lines, ${r.summary.deletedFiles}/${r.budget.maxDeletedFiles} deletions`,
    `  Activity:              ${r.activity.supportedOperations} supported operation(s), ${r.activity.observedMutations} observed mutation(s), ${r.activity.unknownShellMutations} unknown shell mutation(s)`,
    '',
    'Recovery',
    `  Coverage:              ${r.summary.coverage}`,
    `  Checkpointed files:    ${r.recovery.checkpointedFiles}`,
    `  Recoverable hunks:     ${r.recovery.recoverableHunks}`,
    `  Reverted hunks:        ${r.recovery.revertedHunks}`,
    `  Transactions:          ${r.recovery.transactions.length ? r.recovery.transactions.map((t) => `${t.id}=${t.status}`).join(', ') : 'none'}`,
    `  Pending conflicts:     ${r.recovery.pendingConflicts}`,
    `  Recovery state:        ${r.recoveryState}`,
    '',
    'Verification',
    `  Tests:                 ${v.test.status}${v.test.latest ? ` (${v.test.latest.source}, exit ${v.test.latest.exitCode})` : ''}`,
    `  Build:                 ${v.build.status}`,
    `  Lint:                  ${v.lint.status}`,
    `  Type check:            ${v.typecheck.status}`,
    `  Evidence fingerprint:  ${r.evidenceFingerprint.slice(0, 19)}…`,
    '',
    `Findings: ${r.findings.length === 0 ? 'none detected' : ''}`,
    ...r.findings.map((f) => `  - [${f.severity}][${f.code}] ${f.path}: ${f.message}`),
    '',
    `Status: ${r.completionStatus}`,
    `Storage: ${r.storageBytes} bytes (compressed checkpoint objects)`,
    '',
    r.note,
  ];
  return lines;
}

async function interactiveReview(project, ctx, task, delta) {
  const { createInterface } = await import('node:readline/promises');
  const hunks = delta.files.filter((e) => e.netChange).flatMap((e) => e.hunks.map((h) => ({ path: e.path, inScope: e.inScope, h })));
  const nonHunk = delta.files.filter((e) => e.netChange && e.hunks.length === 0);
  const selected = new Set();
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const list = () => {
    hunks.forEach((x, i) =>
      out(`  [${i + 1}] ${selected.has(i) ? 'REVERT' : 'keep  '} ${x.path} ${x.h.id} (+${x.h.newCount} / -${x.h.oldCount})${x.inScope ? '' : '  WARNING: outside authorized scope'}`),
    );
    if (nonHunk.length > 0) {
      out('Non-hunk files (use `llmkit-task undo <task-id> --file <path> --dry-run`):');
      nonHunk.forEach((e) => out(`  - ${e.path} [${e.kind}; coverage ${e.coverage}${e.textReason ? `; ${e.textReason}` : ''}]`));
    }
  };
  out(`TASK: ${task.name} (${task.id})`);
  list();
  out('Actions: inspect <n> | select <n...> | keep <n...> | clear | list | preview | exit');
  try {
    for (;;) {
      const answer = (await rl.question('review> ')).trim();
      const [cmd, ...nums] = answer.split(/\s+/);
      const picks = nums.map((x) => Number(x) - 1).filter((i) => Number.isInteger(i) && i >= 0 && i < hunks.length);
      if (cmd === 'exit' || cmd === 'quit' || cmd === undefined) {
        out('Exited without changes.');
        return null;
      } else if (cmd === 'list') {
        list();
      } else if (cmd === 'inspect') {
        for (const i of picks) {
          const { h, path } = hunks[i];
          out(`${path} ${h.id}`);
          h.preimage.forEach((l) => out(`  -${redactText(l.replace(/\r?\n$/, ''), 200)}`));
          h.postimage.forEach((l) => out(`  +${redactText(l.replace(/\r?\n$/, ''), 200)}`));
        }
      } else if (cmd === 'select') {
        picks.forEach((i) => selected.add(i));
        list();
      } else if (cmd === 'keep') {
        picks.forEach((i) => selected.delete(i));
        list();
      } else if (cmd === 'clear') {
        selected.clear();
        list();
      } else if (cmd === 'preview') {
        if (selected.size === 0) {
          out('Nothing selected for rollback.');
          continue;
        }
        const plan = buildUndoPlan(project, { taskId: task.id, hunks: [...selected].map((i) => hunks[i].h.id), ...ctx });
        out(formatPlan(plan));
        return plan;
      } else {
        out('Unknown action.');
      }
    }
  } finally {
    rl.close();
  }
}

export async function main(args, { env = process.env } = {}) {
  const opts = parseArgs(args);
  if (opts.help) {
    out(usage);
    return EXIT.SUCCESS;
  }
  const f = opts.flags;
  const project = safeProjectRoot(f.project ?? process.cwd());
  const ctx = { externalStateDir: resolveExternalStateDir(f['state-dir'] ?? null, env), secret: resolveSecret(env), env };
  const json = Boolean(f.json);
  const print = (value, textLines) => out(json ? JSON.stringify(value, null, 2) : textLines);
  const [first, second] = opts.positionals;

  switch (opts.command) {
    case 'start': {
      const res = startTask(project, { name: f.name, profile: f.profile ?? null, scope: f.scope, ...ctx });
      print(res, [
        `llmkit-task: started ${res.taskId} "${res.name}" (profile ${res.profile}; budget ${res.budget.maxChangedFiles} files / ${res.budget.maxChangedLines} lines / ${res.budget.maxDeletedFiles} deletions)`,
        `Scope: ${res.scope.include.length ? res.scope.include.join(', ') : 'unrestricted'}`,
        `Baseline: ${res.branch}@${res.head ? String(res.head).slice(0, 8) : 'unborn'}; pre-existing dirty ${res.preExistingDirty}, untracked ${res.preExistingUntracked} (preserved, not attributed to the task)`,
        res.recoveryEnabled ? 'Pre-write checkpoints: enabled for supported edit tools.' : 'Pre-write checkpoints: disabled (recovery.enabled is false).',
      ]);
      return EXIT.SUCCESS;
    }
    case 'finish':
    case 'abandon': {
      if (opts.command === 'abandon' && (!f.reason || f.reason.trim().length < 3)) {
        throw new TaskError('INVALID_INPUT', 'abandon requires --reason');
      }
      const res = finishTask(project, { abandon: opts.command === 'abandon', reason: f.reason ?? null, ...ctx });
      print(res, [
        `llmkit-task: ${res.taskId} ${res.status} with status ${res.completionStatus}`,
        `Files changed: ${res.summary.filesChanged} | +${res.summary.added} / -${res.summary.removed} | coverage ${res.summary.coverage}`,
        ...res.findings.map((x) => `  - [${x.code}] ${x.path}: ${x.message}`),
        'The task delta is now immutable; review it with `llmkit-task diff ' + res.taskId + '`.',
      ]);
      return res.completionStatus === 'VIOLATIONS_PENDING' ? EXIT.POLICY_VIOLATION : EXIT.SUCCESS;
    }
    case 'status':
    case 'report':
    case 'show':
    case 'list': {
      if (opts.command === 'list') {
        const res = listTasks(project, ctx);
        print(res, res.tasks.length ? res.tasks.map((t) => `${t.id}${t.id === res.activeTaskId ? ' *' : '  '} ${t.status.padEnd(9)} ${t.name}`) : 'No tasks recorded.');
        return EXIT.SUCCESS;
      }
      if (opts.command === 'show') {
        const res = showTask(project, { taskId: first ?? null, ...ctx });
        print(res, JSON.stringify(res, null, 2));
        return EXIT.SUCCESS;
      }
      if (opts.command === 'status') {
        const guard = loadTaskGuard(project, ctx);
        if (!guard.enabled) {
          print({ active: false, reason: guard.error ?? guard.reason }, `llmkit-task: inactive (${guard.error ?? guard.reason})`);
          return EXIT.SUCCESS;
        }
        const res = listTasks(project, ctx);
        if (!res.activeTaskId) {
          print({ active: false, tasks: res.tasks.length }, `llmkit-task: no active task (${res.tasks.length} recorded). Start one with \`llmkit-task start --name "<task>"\`.`);
          return EXIT.SUCCESS;
        }
      }
      const report = buildTaskReport(project, { taskId: first ?? null, ...ctx });
      print(report, formatReport(report));
      return EXIT.SUCCESS;
    }
    case 'diff': {
      const guard = loadTaskGuard(project, ctx);
      if (!guard.enabled) {
        throw new TaskError('UNSUPPORTED', `Task Guard is not active: ${guard.error ?? guard.reason}`);
      }
      const task = loadTask(guard.store, resolveTaskId(guard, first ?? null));
      const delta = loadTaskDelta(guard, task);
      let view = delta;
      const fileFilter = f.file.map(normalizePosixPath);
      if (fileFilter.length > 0) {
        view = { ...delta, files: delta.files.filter((e) => fileFilter.includes(e.path)) };
      }
      if (json && f.stat) {
        print({ taskId: task.id, kind: delta.kind, summary: delta.summary, files: view.files.filter((e) => e.netChange).map(({ hunks, ...rest }) => ({ ...rest, hunks: hunks.map((h) => ({ id: h.id, oldStart: h.oldStart, oldCount: h.oldCount, newStart: h.newStart, newCount: h.newCount })) })) });
      } else {
        print(view, formatDiff(view, task, { stat: Boolean(f.stat) }));
      }
      return EXIT.SUCCESS;
    }
    case 'review': {
      const guard = loadTaskGuard(project, ctx);
      if (!guard.enabled) {
        throw new TaskError('UNSUPPORTED', `Task Guard is not active: ${guard.error ?? guard.reason}`);
      }
      const task = loadTask(guard.store, resolveTaskId(guard, first ?? null));
      const delta = loadTaskDelta(guard, task);
      if (f.select) {
        const plan = buildUndoPlan(project, { taskId: task.id, hunks: f.select.split(',').map((x) => x.trim()).filter(Boolean), ...ctx });
        print(plan, formatPlan(plan));
        return plan.summary.conflicts > 0 ? EXIT.CONFLICT : EXIT.SUCCESS;
      }
      if (!json && process.stdin.isTTY && process.stdout.isTTY && !f['no-interactive']) {
        await interactiveReview(project, ctx, task, delta);
        return EXIT.SUCCESS;
      }
      print(delta, formatDiff(delta, task, { stat: true }));
      return EXIT.SUCCESS;
    }
    case 'verify': {
      const res = runVerification(project, { taskId: first ?? null, command: f.command ?? null, categories: f.only ? f.only.split(',').map((x) => x.trim()) : null, ...ctx });
      print(res, [
        `llmkit-task verify (${res.taskId}):`,
        ...res.results.map((r) => `  ${r.category.padEnd(9)} ${r.passed ? 'PASSED' : r.zeroTests ? 'ZERO_TESTS_REJECTED' : 'FAILED'} (exit ${r.exitCode}, NATIVE_EXIT_CODE, ${r.durationMs} ms): ${redactText(r.command, 120)}`),
      ]);
      return res.ok ? EXIT.SUCCESS : EXIT.POLICY_VIOLATION;
    }
    case 'undo': {
      if (!first) {
        throw new TaskError('INVALID_INPUT', 'undo requires a task id');
      }
      const plan = buildUndoPlan(project, { taskId: first, files: f.file, hunks: f.hunk, operation: f.operation ?? null, outsideScope: Boolean(f['outside-scope']), ...ctx });
      print(plan, formatPlan(plan));
      if (plan.summary.eligible === 0 && (plan.summary.conflicts > 0 || plan.summary.unsupported > 0)) {
        return plan.summary.unsupported > 0 && plan.summary.conflicts === 0 ? EXIT.UNSUPPORTED : EXIT.CONFLICT;
      }
      return EXIT.SUCCESS;
    }
    case 'recovery': {
      if (first === 'apply') {
        if (!second) {
          throw new TaskError('INVALID_INPUT', 'recovery apply requires a plan id');
        }
        const res = applyRecoveryPlan(project, {
          planId: second,
          confirm: f.confirm ?? null,
          approveDeletions: Boolean(f['approve-deletions']),
          acceptUnpreserved: Boolean(f['accept-unpreserved']),
          ...ctx,
        });
        print(res, [
          `llmkit-task: ${res.recoveryId} ${res.status} (plan ${res.planId}, task ${res.taskId}, recovery state ${res.recoveryState})`,
          ...res.items.map((i) => `  ${i.status.padEnd(8)} ${i.path} ${i.action}${i.hunks?.length ? ` [${i.hunks.join(', ')}]` : ''}${i.error ? `: ${i.error}` : ''}`),
          ...res.skipped.map((s) => `  SKIPPED  ${s.path} (${s.status}: ${s.conflicts.map((c) => c.code).join(', ')})`),
          res.verification,
          `Undo this recovery: ${res.undoCommand}`,
        ]);
        return res.status === 'COMPLETED' ? EXIT.SUCCESS : res.status === 'PARTIAL' ? EXIT.PARTIAL_RECOVERY : EXIT.CONFLICT;
      }
      if (first === 'show-plan') {
        const res = showPlan(project, { planId: second, ...ctx });
        print(res, formatPlan(res));
        return EXIT.SUCCESS;
      }
      if (first === 'history') {
        const res = recoveryHistory(project, { taskId: second ?? null, ...ctx });
        print(res, res.length ? res.map((r) => `${r.recoveryId} ${r.status} task=${r.taskId} plan=${r.planId} files=${(r.files ?? []).map((x) => `${x.path}:${x.status}`).join(', ')}`) : 'No recovery transactions recorded.');
        return EXIT.SUCCESS;
      }
      if (first === 'show') {
        const res = showRecovery(project, { recoveryId: second, ...ctx });
        print(res, JSON.stringify(res, null, 2));
        return EXIT.SUCCESS;
      }
      if (first === 'undo') {
        const plan = buildRecoveryUndoPlan(project, { recoveryId: second, ...ctx });
        print(plan, formatPlan(plan));
        return plan.summary.eligible === 0 ? EXIT.CONFLICT : EXIT.SUCCESS;
      }
      throw new TaskError('INVALID_INPUT', 'recovery expects: apply | show-plan | history | show | undo');
    }
    case 'scope': {
      if (first === 'request') {
        const parseNonNeg = (raw, flag) => {
          if (raw === undefined) {
            return null;
          }
          if (!/^\d+$/.test(String(raw).trim())) {
            throw new TaskError('INVALID_INPUT', `${flag} must be a non-negative integer`);
          }
          return Number.parseInt(raw, 10);
        };
        const res = requestScopeExpansion(project, {
          paths: f.path,
          reason: f.reason,
          maxChangedFiles: parseNonNeg(f['max-files'], '--max-files'),
          maxChangedLines: parseNonNeg(f['max-lines'], '--max-lines'),
          ...ctx,
        });
        print(res, [`llmkit-task: scope request ${res.request.id} recorded (PENDING).`, `Developer approval: ${res.approvalCommand}`]);
        return EXIT.SUCCESS;
      }
      if (first === 'approve') {
        const res = approveScopeExpansion(project, { requestId: second, confirm: f.confirm ?? null, ...ctx });
        print(res, `llmkit-task: ${res.requestId} approved for ${res.taskId}; scope now ${res.scope.join(', ')}`);
        return EXIT.SUCCESS;
      }
      throw new TaskError('INVALID_INPUT', 'scope expects: request | approve');
    }
    default:
      throw new TaskError('INVALID_INPUT', `Unhandled command ${opts.command}`);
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
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      const code = exitFor(error);
      if (process.argv.includes('--json')) {
        console.log(JSON.stringify({ ok: false, error: error.message, code: error.code ?? 'INTERNAL', exitCode: code }));
      } else {
        console.error(`llmkit-task: ${error.message}`);
      }
      process.exitCode = code;
    });
}
