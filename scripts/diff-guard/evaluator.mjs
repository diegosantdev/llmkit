// Policy evaluation, approval verification, pre-tool scope check and Stop anti-loop guard.
import { existsSync } from 'node:fs';
import {
  APPROVALS_FILE,
  SESSION_FILE,
  atomicWriteJson,
  policyPath,
  resolveSafeProjectPath,
  sealEnvelope,
  stateFilePath,
  verifyEnvelope,
  withLock,
} from './store.mjs';
import {
  DEFAULT_POLICY,
  isInternalLlmkitPath,
  loadPolicyFile,
  matchesAnyGlob,
  normalizePosixPath,
} from './policy.mjs';
import { inspectSessionChanges } from './git-inspect.mjs';
import { loadEvidence, summarizeEvidence } from './evidence.mjs';
import { TASK_EVIDENCE_GAP_CODES, collectActiveTaskFindings, loadActiveTaskScope, updateTaskStopState } from '../tasks/engine.mjs';

export function loadApprovals(projectRoot, { externalStateDir = null, secret = null } = {}) {
  const file = stateFilePath(projectRoot, APPROVALS_FILE, externalStateDir);
  const env = verifyEnvelope(file, 'diff-approvals', { secret });
  if (!env.exists) {
    return { exists: false, valid: true, entries: [], error: null };
  }
  if (!env.valid) {
    return { exists: true, valid: false, entries: [], error: env.error };
  }
  const entries = env.payload?.entries;
  if (!Array.isArray(entries)) {
    return { exists: true, valid: false, entries: [], error: 'Malformed approvals list' };
  }
  return { exists: true, valid: true, entries, error: null };
}

export function loadSession(projectRoot, { externalStateDir = null, secret = null } = {}) {
  const file = stateFilePath(projectRoot, SESSION_FILE, externalStateDir);
  const env = verifyEnvelope(file, 'diff-session', { secret });
  if (!env.exists) {
    return { exists: false, valid: true, session: null, error: null };
  }
  if (!env.valid) {
    return { exists: true, valid: false, session: null, error: env.error };
  }
  return { exists: true, valid: true, session: env.payload, error: null };
}

export function loadActiveGuardContext(projectRoot, { externalStateDir = null, secret = null } = {}) {
  const polPath = policyPath(projectRoot);
  const hasPolicyFile = existsSync(polPath);
  const sessionState = loadSession(projectRoot, { externalStateDir, secret });
  const approvalsState = loadApprovals(projectRoot, { externalStateDir, secret });
  const evidenceState = loadEvidence(projectRoot, { externalStateDir, secret });

  if (!hasPolicyFile && !sessionState.exists) {
    return { active: false, reason: 'No Diff Guard policy or active session', policy: null, sessionState, approvalsState, evidenceState };
  }

  let policy = DEFAULT_POLICY;
  let policySha256 = null;
  let policyError = null;
  if (hasPolicyFile) {
    try {
      const loaded = loadPolicyFile(polPath);
      policy = loaded.policy;
      policySha256 = loaded.sha256;
    } catch (error) {
      policyError = error.message;
    }
  }

  if (policyError) {
    return {
      active: true,
      policyTampered: true,
      policyError,
      policy: DEFAULT_POLICY,
      policySha256: null,
      sessionState,
      approvalsState,
      evidenceState,
    };
  }

  // If explicitly disabled in policy AND no active session was started with an earlier policy, remain inactive.
  const policyTampered = Boolean(
    sessionState.valid &&
      sessionState.session?.active &&
      sessionState.session.policySha256 &&
      sessionState.session.policySha256 !== policySha256,
  );

  if (!policy.enabled && !policyTampered) {
    return { active: false, reason: 'Diff Guard disabled in .llmkit/diff-guard.json', policy, policySha256, sessionState, approvalsState, evidenceState };
  }

  return {
    active: true,
    policyTampered,
    policyError: policyTampered
      ? 'Policy file .llmkit/diff-guard.json was modified or deleted after the Diff Guard session started'
      : null,
    policy,
    policySha256,
    sessionState,
    approvalsState,
    evidenceState,
  };
}

function effectiveScope(policy, session, approvals) {
  const include = new Set([
    ...(policy?.scope?.include ?? []),
    ...(session?.scope ?? []),
    ...approvals.filter((a) => a.type === 'scope' && a.pattern).map((a) => a.pattern),
  ]);
  const exclude = new Set(policy?.scope?.exclude ?? []);
  return { include: [...include], exclude: [...exclude] };
}

function isApprovedException(approvals, { code, path }) {
  return approvals.some((a) => {
    if (a.type === 'rule' && a.rule === code) {
      return !a.path || normalizePosixPath(a.path) === normalizePosixPath(path ?? '');
    }
    if (a.type === 'path' && path && matchesAnyGlob(path, [a.path])) {
      return true;
    }
    if (a.type === 'limits' && ['changed-files-limit', 'deleted-file-limit', 'changed-lines-limit'].includes(code)) {
      return true;
    }
    return false;
  });
}

// Pre-tool check for planned file edits/writes (Claude Write/Edit/MultiEdit and Codex apply_patch).
export function checkPlannedPaths(projectRoot, candidatePaths, { externalStateDir = null, secret = null } = {}) {
  const ctx = loadActiveGuardContext(projectRoot, { externalStateDir, secret });
  if (!ctx.active) {
    return { active: false, decision: 'allow', violations: [] };
  }

  const session = ctx.sessionState.valid ? ctx.sessionState.session : null;
  const approvals = ctx.approvalsState.valid
    ? ctx.approvalsState.entries.filter((e) => !session?.sessionId || e.sessionId === session.sessionId)
    : [];
  const mode = session?.mode ?? ctx.policy.mode;
  const taskScope = loadActiveTaskScope(projectRoot, { externalStateDir, secret });
  const hasActiveTaskScope = Boolean(taskScope.active && !taskScope.integrityError);
  const scope = effectiveScope(ctx.policy, session, approvals);
  const violations = [];

  if (taskScope.active && taskScope.integrityError) {
    violations.push({
      code: 'task-state-error',
      severity: 'critical',
      path: '.llmkit/tasks',
      message: `Task Guard state failed integrity verification: ${taskScope.integrityError}`,
      blocking: true,
    });
  }

  if (ctx.policyTampered || !ctx.sessionState.valid || !ctx.approvalsState.valid) {
    violations.push({
      code: ctx.policyTampered ? 'policy-tampered' : 'state-tampered',
      severity: 'critical',
      path: '.llmkit',
      message: ctx.policyError || ctx.sessionState.error || ctx.approvalsState.error,
      blocking: true,
    });
  }

  for (const rawPath of candidatePaths) {
    const resolved = resolveSafeProjectPath(projectRoot, rawPath);
    if (!resolved.valid) {
      violations.push({
        code: 'unsafe-path',
        severity: 'critical',
        path: rawPath,
        message: `Unsafe write target refused (${resolved.reason}): ${rawPath}`,
        blocking: true,
      });
      continue;
    }
    const rel = resolved.relPath;
    if (isInternalLlmkitPath(rel)) {
      violations.push({
        code: 'llmkit-state-protected',
        severity: 'critical',
        path: rel,
        message: `Direct agent modification of Diff Guard control/state path "${rel}" is blocked.`,
        blocking: true,
      });
      continue;
    }
    if (matchesAnyGlob(rel, ctx.policy.protectedPaths) && !isApprovedException(approvals, { code: 'protected-path', path: rel })) {
      violations.push({
        code: 'protected-path',
        severity: 'high',
        path: rel,
        message: `Target "${rel}" matches protectedPaths policy.`,
        blocking: mode === 'strict',
      });
    }
    if (!hasActiveTaskScope && ctx.policy.scope.enforce && scope.include.length > 0) {
      const inScope = matchesAnyGlob(rel, scope.include) && !matchesAnyGlob(rel, scope.exclude);
      if (!inScope && !isApprovedException(approvals, { code: 'out-of-scope', path: rel })) {
        violations.push({
          code: 'out-of-scope',
          severity: 'high',
          path: rel,
          message: `Target "${rel}" is outside the authorized scope (${scope.include.join(', ')}). Request scope expansion approval before editing.`,
          blocking: mode === 'strict',
        });
      }
    }
  }

  const hasBlocking = violations.some((v) => v.blocking);
  const decision = hasBlocking ? 'deny' : violations.length > 0 && mode !== 'observe' ? 'warn' : 'allow';
  return { active: true, mode, decision, violations };
}

export function evaluateProjectDiff(projectRoot, { externalStateDir = null, secret = null } = {}) {
  const ctx = loadActiveGuardContext(projectRoot, { externalStateDir, secret });
  if (!ctx.active) {
    return {
      status: 'INACTIVE',
      active: false,
      mode: null,
      reason: ctx.reason,
      violations: [],
      changes: [],
      baselinePreserved: [],
      scopeStatus: [],
      testEvidence: null,
    };
  }

  const session = ctx.sessionState.valid ? ctx.sessionState.session : null;
  const mode = session?.mode ?? ctx.policy.mode;
  const effectivePolicy = session?.policySnapshot ?? ctx.policy;
  const approvals = ctx.approvalsState.valid
    ? ctx.approvalsState.entries.filter((e) => !session?.sessionId || e.sessionId === session.sessionId)
    : [];
  const taskState = collectActiveTaskFindings(projectRoot, { externalStateDir, secret });
  const hasActiveTask = Boolean(taskState.active && !taskState.integrityError);
  const scope = hasActiveTask
    ? {
        include: [
          ...new Set([
            ...(taskState.task.scope?.include ?? []),
            ...(taskState.task.approvals ?? []).flatMap((a) => a.paths ?? []),
          ]),
        ],
        exclude: [...(taskState.task.scope?.exclude ?? [])],
      }
    : effectiveScope(effectivePolicy, session, approvals);

  const inspection = inspectSessionChanges(projectRoot, session?.baseline ?? (hasActiveTask ? taskState.fullBaseline : null));
  if (!inspection.isGitRepo) {
    return {
      status: 'NO_GIT',
      active: true,
      mode,
      reason: inspection.error,
      violations: [
        {
          code: 'no-git-repo',
          severity: 'high',
          path: '.',
          message: `Git repository unavailable (${inspection.error}); Diff Guard cannot inspect Git diffs.`,
          blocking: false,
          approved: false,
        },
      ],
      changes: [],
      baselinePreserved: [],
      scopeStatus: [],
      testEvidence: null,
    };
  }

  const violations = [];
  const pushViolation = (code, severity, path, message, { forceBlock = false } = {}) => {
    const approved = !forceBlock && isApprovedException(approvals, { code, path });
    if (approved) {
      return;
    }
    const blocking = forceBlock || mode === 'strict';
    violations.push({ code, severity, path, message, blocking, approved: false });
  };

  // Integrity & tamper checks always fail closed (blocking even outside strict if tampered!).
  if (ctx.policyTampered) {
    pushViolation('policy-tampered', 'critical', '.llmkit/diff-guard.json', ctx.policyError, { forceBlock: true });
  }
  if (!ctx.sessionState.valid) {
    pushViolation('state-tampered', 'critical', '.llmkit/diff-session.json', ctx.sessionState.error, { forceBlock: true });
  }
  if (!ctx.approvalsState.valid) {
    pushViolation('state-tampered', 'critical', '.llmkit/diff-approvals.json', ctx.approvalsState.error, { forceBlock: true });
  }

  for (const esc of inspection.symlinkEscapes) {
    pushViolation('symlink-escape', 'critical', esc.path, esc.reason, { forceBlock: true });
  }

  if (effectivePolicy.checks.branchChanges && inspection.branchChanged) {
    pushViolation(
      'branch-changed',
      'high',
      '.git/HEAD',
      `Branch changed during session (${session.baseline.branch} -> ${inspection.branch}).`,
    );
  }
  if (effectivePolicy.checks.branchChanges && inspection.headChanged && !inspection.branchChanged) {
    pushViolation(
      'head-changed',
      'medium',
      '.git/HEAD',
      `HEAD commit changed during session (${session.baseline.head?.slice(0, 8)} -> ${inspection.head?.slice(0, 8)}).`,
    );
  }

  const scopeStatus = [];
  for (const change of inspection.changes) {
    let inScope = true;
    if (effectivePolicy.scope.enforce && scope.include.length > 0) {
      inScope = matchesAnyGlob(change.path, scope.include) && !matchesAnyGlob(change.path, scope.exclude);
      scopeStatus.push({ path: change.path, status: inScope ? 'In scope' : 'Out of scope', kind: change.kind });
      if (!inScope && !hasActiveTask) {
        pushViolation(
          'out-of-scope',
          'high',
          change.path,
          `File "${change.path}" (${change.kind}) is outside authorized scope (${scope.include.join(', ')}).`,
        );
      }
    } else {
      scopeStatus.push({ path: change.path, status: 'Unrestricted', kind: change.kind });
    }

    if (matchesAnyGlob(change.path, effectivePolicy.protectedPaths)) {
      pushViolation(
        'protected-path',
        'high',
        change.path,
        `Protected path "${change.path}" was ${change.kind}.`,
      );
    }

    if (effectivePolicy.checks.dependencyChanges && change.isDependencyFile) {
      pushViolation(
        'dependency-changed',
        'medium',
        change.path,
        `Dependency manifest or lockfile "${change.path}" was ${change.kind}.`,
      );
    }

    if (effectivePolicy.checks.configChanges && change.isConfigFile && (!inScope || scope.include.length === 0)) {
      pushViolation(
        'config-changed',
        'medium',
        change.path,
        `Configuration file "${change.path}" was ${change.kind}.`,
      );
    }

    if (effectivePolicy.checks.testDeletion && change.kind === 'deleted' && change.isTestFile) {
      pushViolation(
        'test-deleted',
        'high',
        change.path,
        `Existing test file "${change.path}" was deleted.`,
      );
    }

    if (change.permissionChanged) {
      pushViolation(
        'permission-changed',
        'medium',
        change.path,
        `File mode/permissions changed on "${change.path}".`,
      );
    }
  }

  if (effectivePolicy.checks.secrets) {
    for (const finding of inspection.secretFindings) {
      pushViolation(
        'secret-added',
        'critical',
        finding.path,
        `Credential-shaped content added to "${finding.path}" (${finding.patterns.join(', ')}). Value omitted.`,
      );
    }
  }

  if (effectivePolicy.checks.testDeletion) {
    for (const item of inspection.testWeakening) {
      pushViolation('test-weakened', 'high', item.path, item.detail);
    }
  }

  if (!hasActiveTask) {
    if (inspection.summary.totalFiles > effectivePolicy.limits.maxChangedFiles) {
      pushViolation(
        'changed-files-limit',
        'medium',
        '.',
        `Changed files (${inspection.summary.totalFiles}) exceed limit (${effectivePolicy.limits.maxChangedFiles}).`,
      );
    }
    if (inspection.summary.deletedFiles > effectivePolicy.limits.maxDeletedFiles) {
      pushViolation(
        'deleted-file-limit',
        'high',
        '.',
        `Deleted files (${inspection.summary.deletedFiles}) exceed limit (${effectivePolicy.limits.maxDeletedFiles}).`,
      );
    }
    if (inspection.summary.changedLines > effectivePolicy.limits.maxChangedLines) {
      pushViolation(
        'changed-lines-limit',
        'medium',
        '.',
        `Changed lines (${inspection.summary.changedLines}) exceed limit (${effectivePolicy.limits.maxChangedLines}).`,
      );
    }
  }

  const testEvidence = summarizeEvidence(ctx.evidenceState, {
    sessionId: session?.sessionId ?? null,
    currentDiffFingerprint: inspection.diffFingerprint,
    hasCodeChanges: inspection.summary.hasCodeChanges,
  });

  if (testEvidence.tampered) {
    pushViolation('evidence-tampered', 'critical', '.llmkit/test-evidence.json', testEvidence.error, {
      forceBlock: true,
    });
  } else if (!hasActiveTask && effectivePolicy.checks.requireTestEvidence && inspection.summary.hasCodeChanges) {
    if (!testEvidence.freshForCurrentDiff) {
      const latestIsMasked = Boolean(testEvidence.latestRun?.masked);
      if (testEvidence.stale) {
        pushViolation(
          'stale-test-evidence',
          'high',
          '.',
          'Code changed after the last passing test run; re-run relevant tests on the current diff.',
        );
      }
      if (latestIsMasked || (!testEvidence.stale && testEvidence.maskedAttempts > 0)) {
        pushViolation(
          'masked-test-command',
          'high',
          '.',
          'Failure-masking test command detected and rejected; run real unmasked tests on the current diff.',
        );
      }
      if (!testEvidence.stale && testEvidence.maskedAttempts === 0) {
        pushViolation(
          'missing-test-evidence',
          'high',
          '.',
          'Code changes have no passing test evidence recorded for the current diff fingerprint.',
        );
      }
    }
  }

  // Task Guard findings flow through the same Completion Guard pipeline when enabled.
  let taskSummary = null;
  if (taskState.active && taskState.integrityError) {
    pushViolation('task-state-tampered', 'critical', '.llmkit/tasks', `Task Guard state failed integrity verification: ${taskState.integrityError}`, { forceBlock: true });
  } else if (hasActiveTask) {
    for (const finding of taskState.evaluation.findings) {
      if (finding.severity === 'low') {
        violations.push({ ...finding, blocking: false, approved: false });
      } else {
        pushViolation(finding.code, finding.severity, finding.path, finding.message);
      }
    }
    taskSummary = {
      taskId: taskState.task.id,
      name: taskState.task.name,
      profile: taskState.task.profile,
      completionStatus: taskState.evaluation.status,
      coverage: taskState.delta.summary.coverage,
      filesChanged: taskState.delta.summary.filesChanged,
      fingerprint: taskState.delta.fingerprint,
      stopState: taskState.task.stopState ?? { totalBlocks: 0, blocksByFingerprint: {} },
    };
  }

  const blockingCount = violations.filter((v) => v.blocking).length;
  let status = 'PASS';
  if (blockingCount > 0) {
    status = 'BLOCK';
  } else if (violations.length > 0) {
    status = mode === 'observe' ? 'OBSERVED' : 'WARN';
  }

  return {
    status,
    active: true,
    mode,
    sessionId: session?.sessionId ?? null,
    branch: inspection.branch,
    head: inspection.head,
    diffFingerprint: inspection.diffFingerprint,
    scope: scope.include,
    scopeStatus,
    summary: inspection.summary,
    changes: inspection.changes,
    baselinePreserved: inspection.baselinePreserved,
    testEvidence,
    violations,
    checkpoint: session?.checkpoint ?? null,
    task: taskSummary,
    stopState: session?.stopState ?? { totalBlocks: 0, blocksByFingerprint: {} },
    limits: {
      ...effectivePolicy.limits,
      ...effectivePolicy.completion,
    },
    autoRollback: false,
  };
}

// Stop hook completion guard with dual anti-loop limits (per-fingerprint + global task cap).
export function evaluateStopCompletion(
  projectRoot,
  { stopHookActive = false, externalStateDir = null, secret = null } = {},
) {
  return withLock(
    projectRoot,
    () => {
      const report = evaluateProjectDiff(projectRoot, { externalStateDir, secret });
      if (!report.active || report.status === 'INACTIVE') {
        return { action: 'allow', status: 'INACTIVE', report, reason: null };
      }
      if (report.status === 'NO_GIT') {
        return {
          action: 'allow',
          status: 'UNVERIFIED',
          report,
          reason: `Diff Guard UNVERIFIED (no Git repository): ${report.reason}`,
        };
      }

      const blocking = report.violations.filter((v) => v.blocking);
      if (report.status === 'PASS') {
        return { action: 'allow', status: 'PASS', report, reason: null };
      }
      if (blocking.length === 0) {
        const finalStatus = report.violations.length > 0 ? 'VIOLATIONS_PENDING' : 'PASS';
        return {
          action: 'allow',
          status: finalStatus,
          report,
          reason:
            report.violations.length > 0
              ? `Diff Guard (${report.mode}): ${report.violations.length} finding(s) logged (${finalStatus}): ` +
                report.violations.map((v) => `[${v.code}] ${v.message}`).join(' | ')
              : null,
        };
      }

      const maxPerFp = report.limits.maxStopBlocksPerFingerprint ?? 2;
      const maxTotal = report.limits.maxTotalStopBlocks ?? 5;
      const fp = report.diffFingerprint ?? 'unknown';

      const sessionState = loadSession(projectRoot, { externalStateDir, secret });
      const useTaskCounters = !(sessionState.valid && sessionState.session) && Boolean(report.task);
      const prevStop = sessionState.valid && sessionState.session?.stopState
        ? sessionState.session.stopState
        : useTaskCounters
          ? report.task.stopState
          : { totalBlocks: 0, blocksByFingerprint: {} };

      const fpCount = Number(prevStop.blocksByFingerprint?.[fp] ?? 0);
      const totalCount = Number(prevStop.totalBlocks ?? 0);

      // Anti-loop protection: enforce BOTH per-fingerprint cap and global task cap.
      const hitFingerprintLimit = fpCount >= maxPerFp;
      const hitGlobalLimit = totalCount >= maxTotal;
      if (hitFingerprintLimit || hitGlobalLimit) {
        const onlyEvidenceGap = blocking.every((v) =>
          ['missing-test-evidence', 'stale-test-evidence', 'masked-test-command', ...TASK_EVIDENCE_GAP_CODES].includes(v.code),
        );
        const terminalStatus = onlyEvidenceGap ? 'UNVERIFIED' : 'VIOLATIONS_PENDING';
        const limitMsg = hitGlobalLimit
          ? `global stop-block cap (${maxTotal}) reached`
          : `per-fingerprint stop-block cap (${maxPerFp}) reached`;
        return {
          action: 'allow',
          status: terminalStatus,
          loopCapReached: true,
          report,
          reason:
            `Diff Guard allowing exit with status ${terminalStatus} (${limitMsg}; no auto-rollback performed). ` +
            `Unresolved blocking item(s): ${blocking.map((v) => `[${v.code}] ${v.message}`).join(' | ')}`,
        };
      }

      // Increment counters atomically inside session state if a valid session exists.
      if (sessionState.valid && sessionState.session) {
        const nextStop = {
          totalBlocks: totalCount + 1,
          blocksByFingerprint: {
            ...(prevStop.blocksByFingerprint ?? {}),
            [fp]: fpCount + 1,
          },
          lastStopHookActive: Boolean(stopHookActive),
          lastBlockedAt: new Date().toISOString(),
        };
        const updatedSession = { ...sessionState.session, stopState: nextStop };
        atomicWriteJson(
          stateFilePath(projectRoot, SESSION_FILE, externalStateDir),
          sealEnvelope('diff-session', updatedSession, { secret }),
        );
      } else if (useTaskCounters) {
        // No Diff Guard session: keep anti-loop counters on the active task so caps still bound retries.
        updateTaskStopState(
          projectRoot,
          report.task.taskId,
          {
            totalBlocks: totalCount + 1,
            blocksByFingerprint: { ...(prevStop.blocksByFingerprint ?? {}), [fp]: fpCount + 1 },
            lastBlockedAt: new Date().toISOString(),
          },
          { externalStateDir, secret },
        );
      }

      const summaryLines = blocking.slice(0, 6).map((v) => `- [${v.code}] ${v.message}`);
      const more = blocking.length > 6 ? `\n- ...and ${blocking.length - 6} more blocking finding(s).` : '';
      return {
        action: 'block',
        status: 'BLOCK',
        attempt: { fingerprintBlock: fpCount + 1, maxPerFp, totalBlock: totalCount + 1, maxTotal },
        report,
        reason:
          `llmkit Diff Guard blocked completion (${blocking.length} blocking finding(s); ` +
          `attempt ${fpCount + 1}/${maxPerFp} for this diff, ${totalCount + 1}/${maxTotal} total):\n` +
          `${summaryLines.join('\n')}${more}\n` +
          'Fix the violations, run unmasked verification tests, or ask the user to approve an explicit exception.',
      };
    },
    { externalStateDir },
  );
}
