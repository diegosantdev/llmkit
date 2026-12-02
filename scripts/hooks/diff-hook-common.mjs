// Shared helpers for Claude Code and Codex Diff Guard hook adapters.
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { resolveExternalStateDir, resolveSecret } from '../diff-guard.mjs';
import { checkPlannedPaths, evaluateProjectDiff, evaluateStopCompletion, loadActiveGuardContext } from '../diff-guard/evaluator.mjs';
import { appendTestEvidence, classifyTestCommand, inspectTestOutput } from '../diff-guard/evidence.mjs';
import { POLICY_FILE, SESSION_FILE, safeProjectRoot } from '../diff-guard/store.mjs';

export function readHookInput() {
  try {
    const raw = readFileSync(0, 'utf8');
    if (!raw.trim()) {
      return { ok: false, input: null, reason: 'empty input' };
    }
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, input: null, reason: 'payload is not a JSON object' };
    }
    return { ok: true, input: parsed, reason: null };
  } catch (error) {
    return { ok: false, input: null, reason: error.message };
  }
}

export function resolveHookProjectRoot(input, env = process.env) {
  const candidate = input?.cwd || input?.workspace_root || input?.project_root || env.LLMKIT_PROJECT_ROOT || process.cwd();
  if (!candidate || typeof candidate !== 'string' || !existsSync(candidate)) {
    return null;
  }
  let startDir;
  try {
    startDir = safeProjectRoot(resolve(candidate));
  } catch {
    return null;
  }
  // Walk upward (stopping at the enclosing Git root) so tools running in a subdirectory still hit project Diff Guard.
  let current = startDir;
  let gitRoot = null;
  for (let depth = 0; depth < 25; depth++) {
    if (
      existsSync(join(current, '.llmkit', POLICY_FILE)) ||
      existsSync(join(current, '.llmkit', SESSION_FILE))
    ) {
      try {
        return safeProjectRoot(current);
      } catch {
        return null;
      }
    }
    if (existsSync(join(current, '.git'))) {
      gitRoot = current;
      break;
    }
    const parent = dirname(current);
    if (!parent || parent === current) {
      break;
    }
    try {
      current = safeProjectRoot(parent);
    } catch {
      break;
    }
  }
  return gitRoot ?? startDir;
}

export function extractPatchTargetPaths(command) {
  if (typeof command !== 'string') {
    return [];
  }
  const lines = command.replace(/\r\n/g, '\n').trimEnd().split('\n');
  if (lines[0] !== '*** Begin Patch' || lines.at(-1) !== '*** End Patch') {
    return [];
  }
  const paths = new Set();
  for (const line of lines.slice(1, -1)) {
    const m = line.match(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/);
    if (m && m[1].trim()) {
      paths.add(m[1].trim());
    }
  }
  return [...paths];
}

export function extractWriteTargetPaths(toolInput = {}) {
  if (!toolInput || typeof toolInput !== 'object') {
    return [];
  }
  const paths = new Set();
  for (const key of ['file_path', 'path', 'target_file', 'filename']) {
    if (typeof toolInput[key] === 'string' && toolInput[key].trim()) {
      paths.add(toolInput[key].trim());
    }
  }
  if (Array.isArray(toolInput.edits)) {
    for (const edit of toolInput.edits) {
      if (typeof edit?.file_path === 'string' && edit.file_path.trim()) {
        paths.add(edit.file_path.trim());
      }
    }
  }
  return [...paths];
}

export function extractToolOutputText(input) {
  const resp = input?.tool_response ?? input?.tool_result ?? input?.result ?? null;
  if (typeof resp === 'string') {
    return resp;
  }
  if (resp && typeof resp === 'object') {
    const chunks = [];
    for (const key of ['stdout', 'stderr', 'output', 'text']) {
      if (typeof resp[key] === 'string' && resp[key].trim()) {
        chunks.push(resp[key]);
      }
    }
    if (chunks.length > 0) {
      return chunks.join('\n');
    }
  }
  return '';
}

export function extractToolExitCode(input) {
  const resp = input?.tool_response ?? input?.tool_result ?? input?.result ?? null;
  if (resp && typeof resp === 'object') {
    for (const key of ['exitCode', 'exit_code', 'status', 'code']) {
      if (Number.isInteger(resp[key])) {
        return resp[key];
      }
    }
    if (resp.interrupted === true || resp.is_error === true || resp.isError === true || resp.ok === false || resp.success === false) {
      return 1;
    }
    if (resp.metadata && Number.isInteger(resp.metadata.exit_code)) {
      return resp.metadata.exit_code;
    }
  }
  if (Number.isInteger(input?.exit_code)) {
    return input.exit_code;
  }
  if (Number.isInteger(input?.exitCode)) {
    return input.exitCode;
  }
  // Never assume exit 0 when a shell response lacks an explicit exit status.
  return null;
}

export function evaluatePostToolAction(input, { env = process.env } = {}) {
  if (env.LLMKIT_DIFF_GUARD === 'off') {
    return { active: false, context: null, report: null };
  }
  const root = resolveHookProjectRoot(input, env);
  if (!root) {
    return { active: false, context: null, report: null };
  }
  const externalStateDir = resolveExternalStateDir(null, env);
  const secret = resolveSecret(env);
  const ctx = loadActiveGuardContext(root, { externalStateDir, secret });
  if (!ctx.active) {
    return { active: false, context: null, report: null };
  }

  const tool = input?.tool_name;
  const session = ctx.sessionState.valid ? ctx.sessionState.session : null;
  const customTestCmds = ctx.policy?.checks?.testCommands ?? [];

  let recordedTest = null;
  let unverifiedExitNote = null;

  if (['Bash', 'PowerShell'].includes(tool) && typeof input?.tool_input?.command === 'string') {
    const classified = classifyTestCommand(input.tool_input.command, customTestCmds);
    if (classified) {
      const hostExitCode = extractToolExitCode(input);
      const outputText = extractToolOutputText(input);
      const parsedOut = inspectTestOutput(classified.runner, outputText);
      let exitCode = hostExitCode;
      let exitSource = hostExitCode !== null ? 'host-exit-code' : parsedOut.exitSource;
      if (parsedOut.zeroTests) {
        exitCode = null;
        unverifiedExitNote = parsedOut.note;
      } else if (exitCode === null) {
        exitCode = parsedOut.exitCode;
      }
      const preEval = evaluateProjectDiff(root, { externalStateDir, secret });
      if (preEval.isGitRepo !== false && preEval.diffFingerprint) {
        if (exitCode === null && !classified.masked) {
          if (!unverifiedExitNote) {
            unverifiedExitNote =
              `Detected test command (${classified.runner}), but host hook payload did not include an explicit exit code ` +
              'or an unambiguous passing runner summary; cannot record passing verification evidence.';
          }
        } else if (ctx.evidenceState.valid) {
          recordedTest = appendTestEvidence(
            root,
            {
              sessionId: session?.sessionId ?? 'ad-hoc',
              command: input.tool_input.command.trim(),
              runner: classified.runner,
              scope: classified.scope,
              exitCode,
              exitSource: classified.masked && exitCode === null ? 'masked-command' : exitSource,
              masked: classified.masked,
              maskingReasons: classified.maskingReasons,
              diffFingerprint: preEval.diffFingerprint,
              changedFilesAtRun: preEval.changes.map((c) => c.path),
            },
            { externalStateDir, secret },
          );
        }
      }
    }
  }

  const report = evaluateProjectDiff(root, { externalStateDir, secret });
  const parts = [];
  if (unverifiedExitNote) {
    parts.push(unverifiedExitNote);
  }
  if (recordedTest?.masked) {
    parts.push(
      `llmkit Diff Guard rejected failure-masking test command (${recordedTest.maskingReasons.join(', ')}) as verification evidence.`,
    );
  }
  if (report.status === 'NO_GIT') {
    parts.push(`llmkit Diff Guard: ${report.reason}`);
  } else if (report.violations.length > 0 && report.mode !== 'observe') {
    // Filter out missing-test-evidence during mid-task edits so warnings stay focused on diff/scope/tamper issues until Stop.
    const immediate = report.violations.filter((v) => v.code !== 'missing-test-evidence');
    if (immediate.length > 0) {
      const header = `llmkit Diff Guard (${report.mode}; ${report.status}): ${immediate.length} diff finding(s) detected:`;
      const details = immediate.slice(0, 5).map((v) => `- [${v.code}] ${v.path}: ${v.message}`);
      parts.push([header, ...details].join('\n'));
    }
  }

  return {
    active: true,
    recordedTest,
    report,
    context: parts.length > 0 ? parts.join('\n') : null,
  };
}

export function evaluatePreWritePaths(input, paths, { env = process.env } = {}) {
  if (env.LLMKIT_DIFF_GUARD === 'off' || paths.length === 0) {
    return { active: false, decision: 'allow', violations: [] };
  }
  const root = resolveHookProjectRoot(input, env);
  if (!root) {
    return { active: false, decision: 'allow', violations: [] };
  }
  const externalStateDir = resolveExternalStateDir(null, env);
  const secret = resolveSecret(env);
  return checkPlannedPaths(root, paths, { externalStateDir, secret });
}

export function evaluateStopHook(input, { env = process.env } = {}) {
  if (env.LLMKIT_DIFF_GUARD === 'off') {
    return { action: 'allow', status: 'INACTIVE', reason: null };
  }
  const root = resolveHookProjectRoot(input, env);
  if (!root) {
    return { action: 'allow', status: 'INACTIVE', reason: null };
  }
  const externalStateDir = resolveExternalStateDir(null, env);
  const secret = resolveSecret(env);
  return evaluateStopCompletion(root, {
    stopHookActive: Boolean(input?.stop_hook_active),
    externalStateDir,
    secret,
  });
}
