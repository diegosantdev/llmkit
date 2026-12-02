#!/usr/bin/env node
// llmkit-diff CLI: start, status, check, report, approve, stop and init for Diff Guard.
import { randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createCheckpoint } from './checkpoint.mjs';
import {
  MODES,
  buildDefaultPolicy,
  checkRuntimeCompatibility,
  hashBytes,
  loadPolicyFile,
  normalizeGlob,
  normalizePosixPath,
  validatePolicy,
} from './diff-guard/policy.mjs';
import {
  APPROVALS_FILE,
  EVIDENCE_FILE,
  SESSION_FILE,
  atomicWriteJson,
  cleanupOrphanTemps,
  policyPath,
  safeProjectRoot,
  sealEnvelope,
  stateDirectory,
  stateFilePath,
  withLock,
} from './diff-guard/store.mjs';
import { captureBaseline, checkGitRepository } from './diff-guard/git-inspect.mjs';
import { evaluateProjectDiff, loadApprovals, loadSession } from './diff-guard/evaluator.mjs';

const AGENT_SESSION_ENV_VARS = [
  'CLAUDECODE',
  'CLAUDE_CODE_ENTRYPOINT',
  'CODEX_THREAD_ID',
  'CODEX_CI',
  'CODEX_SANDBOX',
  'LLMKIT_AGENT_SESSION',
  'OPENCODE',
];

export const usage = [
  'Usage:',
  '  llmkit-diff init --project <dir> [--mode observe|warn|strict] [--scope <glob> ...] [--force] [--json]',
  '  llmkit-diff start --project <dir> [--scope <glob> ...] [--mode observe|warn|strict] [--checkpoint <new-dir>] [--state-dir <ext-dir>] [--json]',
  '  llmkit-diff status --project <dir> [--state-dir <ext-dir>] [--json]',
  '  llmkit-diff check --project <dir> [--state-dir <ext-dir>] [--json]',
  '  llmkit-diff report --project <dir> [--state-dir <ext-dir>] [--json]',
  '  llmkit-diff approve --project <dir> (--scope <glob> | --rule <code> | --path <rel> | --limits) --reason <text> --confirm-human [--state-dir <ext-dir>] [--json]',
  '  llmkit-diff stop --project <dir> [--state-dir <ext-dir>] [--json]',
  '  llmkit-diff compat [--json]',
].join('\n');

function probeVersion(bin, args = ['--version']) {
  const res = spawnSync(bin, args, { encoding: 'utf8', timeout: 5000, windowsHide: true });
  if (res.error || res.status !== 0) {
    return null;
  }
  return `${res.stdout ?? ''}${res.stderr ?? ''}`.trim().split(/\r?\n/)[0] || null;
}

export function detectLocalCompatibility() {
  return checkRuntimeCompatibility({
    nodeVersion: process.version,
    gitVersion: probeVersion('git', ['--version']),
    codexVersion: probeVersion('codex', ['--version']),
    claudeVersion: probeVersion('claude', ['--version']),
  });
}

function ensure(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

export function resolveSecret(env = process.env) {
  return env.LLMKIT_DIFF_SECRET && env.LLMKIT_DIFF_SECRET.trim().length > 0
    ? env.LLMKIT_DIFF_SECRET.trim()
    : null;
}

export function resolveExternalStateDir(explicitDir = null, env = process.env) {
  const candidate = explicitDir || (env.LLMKIT_DIFF_STATE_DIR && env.LLMKIT_DIFF_STATE_DIR.trim());
  return candidate ? resolve(candidate) : null;
}

export function detectAgentRuntimeEnv(env = process.env) {
  return AGENT_SESSION_ENV_VARS.filter((name) => Boolean(env[name] && String(env[name]).trim() !== '' && env[name] !== '0'));
}

export function initDiffGuard({ project, mode = 'warn', scope = [], force = false } = {}) {
  const root = safeProjectRoot(project);
  const file = policyPath(root);
  if (existsSync(file) && !force) {
    throw new Error(`Policy already exists at ${file}; pass --force to overwrite`);
  }
  const normalizedScopes = scope.map((s) => normalizeGlob(s));
  const policy = buildDefaultPolicy({ mode, scope: normalizedScopes });
  stateDirectory(root);
  atomicWriteJson(file, policy);
  const sha256 = hashBytes(readFileSync(file));
  return { ok: true, operation: 'init', project: root, policyPath: file, sha256, policy };
}

export function startSession(
  {
    project,
    scope = [],
    mode = null,
    checkpointDir = null,
    externalStateDir = null,
    secret = null,
    initIfMissing = false,
  } = {},
) {
  const root = safeProjectRoot(project);
  const extDir = resolveExternalStateDir(externalStateDir);
  const repo = checkGitRepository(root);
  if (!repo.isGitRepo) {
    return {
      ok: false,
      status: 'NO_GIT',
      operation: 'start',
      project: root,
      error: `Git repository required for Diff Guard baseline (${repo.error})`,
    };
  }

  return withLock(
    root,
    () => {
      cleanupOrphanTemps(stateDirectory(root, extDir));
      const polFile = policyPath(root);
      let policy;
      let policySha256;

      if (existsSync(polFile)) {
        const loaded = loadPolicyFile(polFile);
        policy = loaded.policy;
        policySha256 = loaded.sha256;
      } else if (initIfMissing) {
        const created = initDiffGuard({ project: root, mode: mode ?? 'warn', scope });
        policy = created.policy;
        policySha256 = created.sha256;
      } else {
        policy = buildDefaultPolicy({ mode: mode ?? 'warn', scope });
        policySha256 = null;
      }

      if (mode) {
        ensure(MODES.includes(mode), `mode must be one of: ${MODES.join(', ')}`);
        policy = validatePolicy({ ...policy, mode });
      }
      const normalizedScope = scope.map((s) => normalizeGlob(s));
      const baseline = captureBaseline(root);
      if (!baseline.isGitRepo) {
        return { ok: false, status: 'NO_GIT', operation: 'start', project: root, error: baseline.error };
      }

      let checkpoint = null;
      if (checkpointDir) {
        const filesToSnapshot = [
          ...Object.keys(baseline.dirtyWorktree),
          ...Object.keys(baseline.untracked),
        ].filter((p) => {
          const meta = baseline.dirtyWorktree[p] ?? baseline.untracked[p];
          return meta?.exists && !meta.isSymlink;
        });
        if (filesToSnapshot.length > 0) {
          const created = createCheckpoint({
            project: root,
            snapshot: checkpointDir,
            files: filesToSnapshot,
          });
          checkpoint = {
            snapshot: created.snapshot,
            files: created.files.map((f) => f.path),
            manifestDigest: created.digest,
            recoveryCommand: `llmkit-checkpoint recover --snapshot "${created.snapshot}" --output "<new-recovery-dir>"`,
          };
        } else {
          checkpoint = {
            snapshot: null,
            files: [],
            note: 'No pre-existing dirty or untracked files required snapshotting at session start.',
          };
        }
      }

      const sessionId = `dg-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
      const session = {
        sessionId,
        active: true,
        startedAt: new Date().toISOString(),
        projectRoot: root,
        mode: policy.mode,
        scope: normalizedScope,
        policySha256,
        policySnapshot: policy,
        baseline,
        checkpoint,
        stopState: {
          totalBlocks: 0,
          blocksByFingerprint: {},
        },
      };

      atomicWriteJson(stateFilePath(root, SESSION_FILE, extDir), sealEnvelope('diff-session', session, { secret }));
      atomicWriteJson(
        stateFilePath(root, APPROVALS_FILE, extDir),
        sealEnvelope('diff-approvals', { sessionId, entries: [] }, { secret }),
      );
      atomicWriteJson(
        stateFilePath(root, EVIDENCE_FILE, extDir),
        sealEnvelope('test-evidence', { sessionId, chainHead: 'genesis', records: [] }, { secret }),
      );

      return {
        ok: true,
        status: 'STARTED',
        operation: 'start',
        project: root,
        sessionId,
        mode: session.mode,
        scope: [...new Set([...policy.scope.include, ...normalizedScope])],
        branch: baseline.branch,
        head: baseline.head,
        baselineDirtyCount: Object.keys(baseline.dirtyWorktree).length,
        baselineUntrackedCount: Object.keys(baseline.untracked).length,
        checkpoint,
      };
    },
    { externalStateDir: extDir },
  );
}

export function approveException(
  {
    project,
    scope = null,
    rule = null,
    path = null,
    limits = false,
    reason,
    confirmHuman = false,
    externalStateDir = null,
    secret = null,
    env = process.env,
  } = {},
) {
  const root = safeProjectRoot(project);
  const extDir = resolveExternalStateDir(externalStateDir, env);

  // Refuse self-approval attempts from inside known agent tool environments.
  const agentMarkers = detectAgentRuntimeEnv(env);
  if (agentMarkers.length > 0) {
    throw new Error(
      `Approval refused inside agent runtime environment (${agentMarkers.join(', ')}). ` +
        'Exceptions require explicit user approval outside the agent session or through the client native permission prompt.',
    );
  }
  ensure(
    confirmHuman,
    '--confirm-human is required to record an explicit exception (note: TTY alone does not prove human identity; use client native permissions or LLMKIT_DIFF_SECRET for stronger isolation)',
  );
  ensure(typeof reason === 'string' && reason.trim().length >= 3, '--reason is required (at least 3 characters)');

  const selectedTypes = [Boolean(scope), Boolean(rule), Boolean(path && !rule), Boolean(limits)].filter(Boolean).length;
  ensure(selectedTypes === 1, 'Specify exactly one approval target: --scope <glob>, --rule <code> [--path <rel>], --path <rel>, or --limits');

  return withLock(
    root,
    () => {
      const sessionState = loadSession(root, { externalStateDir: extDir, secret });
      ensure(sessionState.valid, sessionState.error || 'Session state integrity failure');
      ensure(sessionState.exists && sessionState.session?.active, 'No active Diff Guard session; run `llmkit-diff start` first');

      const approvalsState = loadApprovals(root, { externalStateDir: extDir, secret });
      ensure(approvalsState.valid, approvalsState.error || 'Approvals state integrity failure');

      const entry = {
        id: `apr-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`,
        sessionId: sessionState.session.sessionId,
        approvedAt: new Date().toISOString(),
        reason: reason.trim(),
        authenticatedBySecret: Boolean(secret),
        ...(scope
          ? { type: 'scope', pattern: normalizeGlob(scope) }
          : rule
            ? { type: 'rule', rule: rule.trim(), ...(path ? { path: normalizePosixPath(path) } : {}) }
            : limits
              ? { type: 'limits' }
              : { type: 'path', path: normalizeGlob(path) }),
      };

      const nextEntries = [...approvalsState.entries, entry];
      atomicWriteJson(
        stateFilePath(root, APPROVALS_FILE, extDir),
        sealEnvelope('diff-approvals', { sessionId: sessionState.session.sessionId, entries: nextEntries }, { secret }),
      );

      return {
        ok: true,
        operation: 'approve',
        project: root,
        sessionId: sessionState.session.sessionId,
        approval: entry,
        trustNote: secret
          ? 'Approval signed with LLMKIT_DIFF_SECRET.'
          : 'Approval recorded locally with SHA-256 envelope. For protection against same-privilege processes, combine with client native permissions and an external LLMKIT_DIFF_STATE_DIR / LLMKIT_DIFF_SECRET.',
      };
    },
    { externalStateDir: extDir },
  );
}

export function stopSession({ project, externalStateDir = null, secret = null } = {}) {
  const root = safeProjectRoot(project);
  const extDir = resolveExternalStateDir(externalStateDir);
  return withLock(
    root,
    () => {
      const sessionState = loadSession(root, { externalStateDir: extDir, secret });
      ensure(sessionState.valid, sessionState.error || 'Session state integrity failure');
      if (!sessionState.exists || !sessionState.session) {
        return { ok: true, operation: 'stop', project: root, status: 'INACTIVE' };
      }
      const closed = { ...sessionState.session, active: false, stoppedAt: new Date().toISOString() };
      atomicWriteJson(stateFilePath(root, SESSION_FILE, extDir), sealEnvelope('diff-session', closed, { secret }));
      return { ok: true, operation: 'stop', project: root, sessionId: closed.sessionId, status: 'STOPPED' };
    },
    { externalStateDir: extDir },
  );
}

export function formatReportText(report, { detailed = false } = {}) {
  const lines = [];
  if (!report.active || report.status === 'INACTIVE') {
    lines.push('llmkit-diff: INACTIVE (no Diff Guard policy or active session).');
    return lines.join('\n');
  }
  if (report.status === 'NO_GIT') {
    lines.push(`llmkit-diff: NO_GIT — ${report.reason}`);
    return lines.join('\n');
  }

  lines.push(`llmkit-diff: ${report.status} (mode=${report.mode}; branch=${report.branch}; session=${report.sessionId ?? 'none'})`);
  lines.push(
    `Changes since baseline: ${report.summary.totalFiles} file(s), ${report.summary.deletedFiles} deleted, ${report.summary.changedLines} changed line(s).`,
  );
  if (report.baselinePreserved.length > 0) {
    lines.push(`Preserved pre-existing dirty/untracked files: ${report.baselinePreserved.length} untouched.`);
  }
  if (report.scope.length > 0) {
    lines.push(`Authorized scope: ${report.scope.join(', ')}`);
  }

  if (detailed && report.scopeStatus.length > 0) {
    lines.push('Scope check:');
    for (const item of report.scopeStatus) {
      lines.push(` - ${item.path} [${item.kind}] => ${item.status}`);
    }
  }

  if (report.testEvidence) {
    lines.push(
      `Test evidence: executed=${report.testEvidence.testsExecuted}, passed=${report.testEvidence.testsPassed}, ` +
        `fresh=${report.testEvidence.freshForCurrentDiff}, scope=${report.testEvidence.verifiedScope}`,
    );
    lines.push(`  ${report.testEvidence.note}`);
  }

  if (report.violations.length > 0) {
    lines.push(`Findings (${report.violations.length}):`);
    for (const v of report.violations) {
      lines.push(` - [${v.blocking ? 'BLOCK' : 'WARN'}][${v.code}] ${v.path}: ${v.message}`);
    }
  } else {
    lines.push('Findings: none.');
  }

  if (detailed && report.checkpoint?.snapshot) {
    lines.push(`Checkpoint snapshot: ${report.checkpoint.snapshot}`);
    lines.push(`Selective recovery (manual only): ${report.checkpoint.recoveryCommand}`);
  }

  lines.push('Note: Diff Guard is an automated inspection guardrail, not a sandbox or security boundary against same-privilege processes.');
  return lines.join('\n');
}

export function parseCliArgs(args) {
  const [command, ...rest] = args;
  if (!command || command === '--help' || command === '-h') {
    return { help: true };
  }
  const validCommands = ['init', 'start', 'status', 'check', 'report', 'approve', 'stop', 'compat'];
  ensure(validCommands.includes(command), `Unknown command "${command}". Expected one of: ${validCommands.join(', ')}`);

  const opts = {
    command,
    project: null,
    mode: null,
    scope: [],
    rule: null,
    path: null,
    reason: null,
    limits: false,
    confirmHuman: false,
    force: false,
    initIfMissing: false,
    checkpointDir: null,
    externalStateDir: null,
    json: false,
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i];
    if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--init') {
      opts.initIfMissing = true;
    } else if (arg === '--limits') {
      opts.limits = true;
    } else if (arg === '--confirm-human') {
      opts.confirmHuman = true;
    } else if (['--project', '--mode', '--scope', '--rule', '--path', '--reason', '--checkpoint', '--state-dir'].includes(arg)) {
      const value = rest[++i];
      ensure(value && !value.startsWith('--'), `${arg} requires a value`);
      if (arg === '--scope') {
        opts.scope.push(value);
      } else if (arg === '--checkpoint') {
        opts.checkpointDir = value;
      } else if (arg === '--state-dir') {
        opts.externalStateDir = value;
      } else {
        const key = arg.slice(2);
        ensure(!opts[key], `Duplicate option ${arg}`);
        opts[key] = value;
      }
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.command !== 'compat') {
    ensure(opts.project, '--project <existing-directory> is required');
  }
  return opts;
}

function main(args) {
  const opts = parseCliArgs(args);
  if (opts.help) {
    console.log(usage);
    return 0;
  }

  if (opts.command === 'compat') {
    const compat = detectLocalCompatibility();
    if (opts.json) {
      console.log(JSON.stringify(compat, null, 2));
    } else {
      console.log(`llmkit-diff compat: ${compat.status}`);
      for (const [name, info] of Object.entries(compat.runtimes)) {
        console.log(` - ${name}: ${info.status} (detected=${info.detected ?? 'not-found'}, required=${info.required})`);
      }
      for (const diag of compat.diagnostics) {
        console.log(` ! [${diag.code}] ${diag.message}`);
      }
    }
    return compat.ok ? 0 : 1;
  }

  const secret = resolveSecret(process.env);
  const extDir = resolveExternalStateDir(opts.externalStateDir, process.env);

  if (opts.command === 'init') {
    const res = initDiffGuard({ project: opts.project, mode: opts.mode ?? 'warn', scope: opts.scope, force: opts.force });
    console.log(opts.json ? JSON.stringify(res, null, 2) : `llmkit-diff: initialized ${res.policyPath} (mode=${res.policy.mode})`);
    return 0;
  }

  if (opts.command === 'start') {
    const res = startSession({
      project: opts.project,
      scope: opts.scope,
      mode: opts.mode,
      checkpointDir: opts.checkpointDir,
      externalStateDir: extDir,
      secret,
      initIfMissing: opts.initIfMissing,
    });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (!res.ok) {
      console.error(`llmkit-diff start: ${res.status} — ${res.error}`);
    } else {
      console.log(
        `llmkit-diff start: session ${res.sessionId} (mode=${res.mode}, branch=${res.branch}, ` +
          `baseline dirty=${res.baselineDirtyCount}, untracked=${res.baselineUntrackedCount})`,
      );
      if (res.scope.length) {
        console.log(`Authorized scope: ${res.scope.join(', ')}`);
      }
    }
    return res.ok ? 0 : 2;
  }

  if (opts.command === 'approve') {
    const res = approveException({
      project: opts.project,
      scope: opts.scope[0] ?? null,
      rule: opts.rule,
      path: opts.path,
      limits: opts.limits,
      reason: opts.reason,
      confirmHuman: opts.confirmHuman,
      externalStateDir: extDir,
      secret,
    });
    console.log(
      opts.json
        ? JSON.stringify(res, null, 2)
        : `llmkit-diff approve: recorded ${res.approval.id} (${res.approval.type}) — ${res.trustNote}`,
    );
    return 0;
  }

  if (opts.command === 'stop') {
    const res = stopSession({ project: opts.project, externalStateDir: extDir, secret });
    console.log(opts.json ? JSON.stringify(res, null, 2) : `llmkit-diff stop: ${res.status}`);
    return 0;
  }

  const root = safeProjectRoot(opts.project);
  const report = evaluateProjectDiff(root, { externalStateDir: extDir, secret });
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatReportText(report, { detailed: opts.command === 'report' || opts.command === 'status' }));
  }

  if (report.status === 'NO_GIT') {
    return 2;
  }
  if (opts.command === 'check' && report.status === 'BLOCK') {
    return 1;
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
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`llmkit-diff: ${error.message}`);
    process.exitCode = 2;
  }
}
