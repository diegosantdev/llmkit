// Task Guard engine: explicit task boundaries, lazy pre-write baselines, operation ledger,
// attribution, task-level diff, change budgets, verification evidence and completion reports.
import { createHash, randomBytes } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative } from 'node:path';
import { scan } from '../hooks/secret-scan.mjs';
import { loadPolicyFile, matchesAnyGlob, normalizeGlob, normalizePosixPath, isInternalLlmkitPath } from '../diff-guard/policy.mjs';
import { SESSION_FILE, digestObject, policyPath, resolveSafeProjectPath, stateFilePath, verifyEnvelope } from '../diff-guard/store.mjs';
import {
  captureBaseline,
  checkGitRepository,
  inspectTestWeakening,
  isCodeFile,
  isConfigFile,
  isDependencyFile,
  isTestFilePath,
  listChangedPathsSinceBaseline,
  runGit,
} from '../diff-guard/git-inspect.mjs';
import { classifyTestCommand, inspectTestOutput } from '../diff-guard/evidence.mjs';
import { buildTextDelta } from './textdiff.mjs';
import {
  IntegrityError,
  appendLedger,
  getObject,
  loadBaseline,
  loadDelta,
  loadIndex,
  loadJournal,
  loadLedger,
  loadTask,
  nextId,
  openTaskStore,
  putObject,
  saveBaseline,
  saveDelta,
  saveIndex,
  saveTask,
  sha256Hex,
  withTaskLock,
} from './store.mjs';

export const LIFECYCLE_STATES = ['ACTIVE', 'COMPLETED', 'ABANDONED'];
export const RECOVERY_STATES = ['NOT_RESTORED', 'PARTIALLY_RESTORED', 'FULLY_RESTORED', 'RECOVERY_CONFLICT', 'RECOVERY_UNAVAILABLE'];
export const COMPLETION_STATES = ['VERIFIED_FOR_CONFIGURED_CHECKS', 'UNVERIFIED', 'VIOLATIONS_PENDING'];
export const ATTRIBUTION = {
  AGENT: 'OBSERVED_AGENT_OPERATION',
  DURING: 'OBSERVED_DURING_TASK',
  PRE_EXISTING: 'PRE_EXISTING_DEVELOPER_CHANGE',
  EXTERNAL: 'EXTERNAL_OR_UNATTRIBUTED',
  UNKNOWN: 'UNKNOWN',
};
const EVIDENCE_GAP_CODES = new Set([
  'task-missing-test-evidence',
  'task-stale-test-evidence',
  'task-masked-test-command',
  'task-test-failed',
  'task-missing-build-evidence',
  'task-missing-lint-evidence',
  'task-missing-typecheck-evidence',
]);
export const TASK_EVIDENCE_GAP_CODES = [...EVIDENCE_GAP_CODES];

export class TaskError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const AGENT_SESSION_ENV_VARS = ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CODEX_THREAD_ID', 'CODEX_CI', 'CODEX_SANDBOX', 'LLMKIT_AGENT_SESSION', 'OPENCODE'];

export function agentRuntimeMarkers(env = process.env) {
  return AGENT_SESSION_ENV_VARS.filter((name) => Boolean(env[name] && String(env[name]).trim() !== '' && env[name] !== '0'));
}

export function refuseInsideAgent(action, env = process.env) {
  const markers = agentRuntimeMarkers(env);
  if (markers.length > 0) {
    throw new TaskError(
      'AUTHORIZATION_REFUSED',
      `${action} refused inside an agent runtime environment (${markers.join(', ')}). ` +
        'This step requires the developer, outside the agent session or through the client native permission prompt.',
    );
  }
}

const SENSITIVE_PART_RE =
  /^(?:\.git|\.ssh|\.gnupg|\.aws|\.azure|\.kube|\.env(?:\..*)?|\.envrc|\.git-credentials|\.npmrc|\.netrc|_netrc|\.pypirc|credentials\.json|id_(?:rsa|ed25519|ecdsa|dsa))$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|keystore|kdbx)$/i;

export function isSensitivePath(rel) {
  return normalizePosixPath(rel)
    .split('/')
    .some((part) => SENSITIVE_PART_RE.test(part) || SENSITIVE_EXT_RE.test(part));
}

export function containsSecret(bytes) {
  if (!bytes || bytes.length === 0) {
    return false;
  }
  const text = bytes[0] === 0xff && bytes[1] === 0xfe ? bytes.toString('utf16le') : bytes.toString('utf8');
  return scan(text).length > 0;
}

export function redactText(text, max = 600) {
  if (typeof text !== 'string') {
    return '';
  }
  const lines = text.split(/\r?\n/).map((line) => (scan(line).length > 0 ? '[REDACTED: credential-shaped content]' : line));
  const joined = lines.join('\n');
  return joined.length > max ? `...${joined.slice(-max)}` : joined;
}

// Guard context

export function loadTaskGuard(root, { externalStateDir = null, secret = null, env = process.env } = {}) {
  if (env.LLMKIT_DIFF_GUARD === 'off') {
    return { enabled: false, reason: 'LLMKIT_DIFF_GUARD=off' };
  }
  let file;
  try {
    file = policyPath(root);
  } catch (error) {
    return { enabled: false, reason: error.message };
  }
  if (!existsSync(file)) {
    return { enabled: false, reason: 'No .llmkit/diff-guard.json policy' };
  }
  let loaded;
  try {
    loaded = loadPolicyFile(file);
  } catch (error) {
    return { enabled: false, reason: 'Invalid policy', error: error.message };
  }
  if (!loaded.policy.enabled || !loaded.policy.tasks.enabled) {
    return { enabled: false, reason: 'Task Guard disabled (tasks.enabled is false)', policy: loaded.policy };
  }
  const store = openTaskStore(root, { externalStateDir, secret });
  return { enabled: true, root, policy: loaded.policy, policySha256: loaded.sha256, store, externalStateDir, secret };
}

function requireGuard(root, opts) {
  const guard = loadTaskGuard(root, opts);
  if (!guard.enabled) {
    throw new TaskError(
      'UNSUPPORTED',
      `Task Guard is not active: ${guard.error ?? guard.reason}. Enable it with "tasks": { "enabled": true } in .llmkit/diff-guard.json.`,
    );
  }
  return guard;
}

function activeSession(guard) {
  try {
    const res = verifyEnvelope(stateFilePath(guard.root, SESSION_FILE, guard.externalStateDir), 'diff-session', { secret: guard.secret });
    return res.valid && res.payload?.active ? res.payload : null;
  } catch {
    return null;
  }
}

export function effectiveMode(guard) {
  return activeSession(guard)?.mode ?? guard.policy.mode;
}

export function getActiveTask(guard) {
  const index = loadIndex(guard.store);
  return index.activeTaskId ? loadTask(guard.store, index.activeTaskId) : null;
}

export function resolveTaskId(guard, taskId) {
  if (taskId) {
    return taskId;
  }
  const index = loadIndex(guard.store);
  if (index.activeTaskId) {
    return index.activeTaskId;
  }
  const last = index.tasks.at(-1);
  if (!last) {
    throw new TaskError('INVALID_INPUT', 'No tasks recorded yet; run `llmkit-task start --name "<task>"`.');
  }
  return last.id;
}

function gitWorktreeIdentity(root) {
  const res = runGit(root, ['rev-parse', '--git-dir', '--git-common-dir']);
  const [gitDir, commonDir] = (res.stdout ?? '').trim().split(/\r?\n/);
  return { root, gitDir: gitDir ?? null, commonDir: commonDir ?? null };
}

let autocrlfCache = new Map();
function autocrlfEnabled(root) {
  if (!autocrlfCache.has(root)) {
    const res = runGit(root, ['config', '--get', 'core.autocrlf']);
    autocrlfCache.set(root, ['true', 'input'].includes((res.stdout ?? '').trim().toLowerCase()));
  }
  return autocrlfCache.get(root);
}

function gitBlobSha1(bytes) {
  return createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

function isIgnored(root, rel) {
  const res = runGit(root, ['check-ignore', '-q', '--', rel]);
  return res.status === 0;
}

export function loadFullBaseline(guard, task) {
  if (task.baseline?.index) {
    return task.baseline;
  }
  const full = loadBaseline(guard.store, task.id);
  if (!full) {
    throw new IntegrityError(`Task baseline for ${task.id} is missing`);
  }
  if (task.baseline?.baselineDigest && full.baselineDigest !== task.baseline.baselineDigest) {
    throw new IntegrityError(`Task baseline digest mismatch for ${task.id}`);
  }
  return full;
}

// Decide whether pre-operation bytes can be shown to equal the task-start state.
function provenanceFor(guard, base, rel, bytes) {
  const sha = bytes ? sha256Hex(bytes) : null;
  const known = base.untracked?.[rel] ?? base.dirtyWorktree?.[rel] ?? null;
  if (known) {
    const expected = known.exists ? known.sha256 : null;
    return expected === sha
      ? { provenance: 'TASK_START_VERIFIED' }
      : { provenance: 'PRE_OPERATION', externalChangeSuspected: true, note: 'contents differ from the task-start fingerprint' };
  }
  const idx = base.index?.[rel];
  if (idx) {
    if (!bytes) {
      return { provenance: 'PRE_OPERATION', externalChangeSuspected: true, note: 'tracked file was absent before the first supported write' };
    }
    if (gitBlobSha1(bytes) === idx.blobSha) {
      return { provenance: 'TASK_START_VERIFIED' };
    }
    if (autocrlfEnabled(guard.root) && bytes.includes(13)) {
      const normalized = Buffer.from(bytes.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');
      if (gitBlobSha1(normalized) === idx.blobSha) {
        return { provenance: 'TASK_START_VERIFIED', note: 'verified against the index blob after core.autocrlf normalization' };
      }
    }
    return {
      provenance: 'PRE_OPERATION',
      note: 'could not verify against the task-start index blob (external edit, filter or EOL conversion)',
    };
  }
  if (!bytes && !isIgnored(guard.root, rel)) {
    return { provenance: 'TASK_START_VERIFIED', note: 'path was neither tracked nor untracked at task start' };
  }
  return { provenance: 'PRE_OPERATION', note: 'path was not visible to Git at task start (ignored or created externally)' };
}

function readCurrent(root, rel) {
  const abs = join(root, ...rel.split('/'));
  let st;
  try {
    st = lstatSync(abs);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { exists: false, available: true, bytes: null, sha256: null, mode: null };
    }
    return { exists: true, available: false, reason: error.code ?? error.message };
  }
  if (st.isSymbolicLink()) {
    return { exists: true, available: false, reason: 'symbolic link', isLink: true };
  }
  if (!st.isFile()) {
    return { exists: true, available: false, reason: 'not a regular file' };
  }
  const bytes = readFileSync(abs);
  return { exists: true, available: true, bytes, sha256: sha256Hex(bytes), mode: st.mode & 0o777, nlink: st.nlink, size: st.size };
}

// Capture a path's original state once per task (must hold the task lock).
function captureBaselineFor(guard, task, rel, { opId = null, cur = null, fullBaseline = null } = {}) {
  if (task.files[rel]?.baseline) {
    return task.files[rel].baseline;
  }
  const limits = guard.policy.checkpoints;
  const state = cur ?? readCurrent(guard.root, rel);
  const base = fullBaseline ?? loadFullBaseline(guard, task);
  let baseline;
  if (!state.available) {
    baseline = { kind: 'UNAVAILABLE', reason: state.reason };
  } else if (!state.exists) {
    baseline = { kind: 'ABSENT', sha256: null, ...provenanceFor(guard, base, rel, null) };
  } else if (state.nlink > 1) {
    baseline = { kind: 'UNAVAILABLE', reason: 'hard-linked file (recovery would break or follow the link)', sha256: state.sha256 };
  } else if (isSensitivePath(rel)) {
    baseline = { kind: 'EXCLUDED_SENSITIVE_PATH', reason: 'credential-like path excluded from checkpoint storage', sha256: state.sha256 };
  } else if (state.size > limits.maxFileBytes) {
    baseline = { kind: 'EXCLUDED_SIZE', reason: `exceeds checkpoints.maxFileBytes (${limits.maxFileBytes})`, sha256: state.sha256 };
  } else if ((task.storedBytes ?? 0) + state.size > limits.maxTaskBytes) {
    baseline = { kind: 'EXCLUDED_SIZE', reason: `task checkpoint budget exhausted (checkpoints.maxTaskBytes ${limits.maxTaskBytes})`, sha256: state.sha256 };
  } else if (containsSecret(state.bytes)) {
    baseline = { kind: 'EXCLUDED_SECRET', reason: 'credential-shaped content is never written to checkpoint storage', sha256: state.sha256 };
  } else {
    const put = putObject(guard.store, state.bytes);
    task.storedBytes = (task.storedBytes ?? 0) + state.size;
    baseline = {
      kind: 'CONTENT',
      sha256: state.sha256,
      object: put.sha,
      size: state.size,
      mode: state.mode,
      ...provenanceFor(guard, base, rel, state.bytes),
    };
  }
  baseline.capturedAt = new Date().toISOString();
  baseline.opId = opId;
  task.files[rel] = { ...(task.files[rel] ?? {}), baseline, lastKnownSha: state.sha256 ?? null, operations: task.files[rel]?.operations ?? [] };
  return baseline;
}

function historyObject(guard, task, rel, cur) {
  if (!cur.available || !cur.exists) {
    return cur.exists ? { exists: true, sha256: cur.sha256 ?? null, object: null, mode: cur.mode ?? null } : { exists: false, sha256: null, object: null, mode: null };
  }
  const limits = guard.policy.checkpoints;
  if (cur.nlink > 1 || isSensitivePath(rel) || cur.size > limits.maxFileBytes || (task.storedBytes ?? 0) + cur.size > limits.maxTaskBytes || containsSecret(cur.bytes)) {
    return { exists: true, sha256: cur.sha256, object: null, mode: cur.mode ?? null };
  }
  const put = putObject(guard.store, cur.bytes);
  if (put.stored) {
    task.storedBytes = (task.storedBytes ?? 0) + cur.size;
  }
  return { exists: true, sha256: cur.sha256, object: put.sha, mode: cur.mode ?? null };
}

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

// On case-insensitive filesystems, align resolved paths with actual on-disk casing (or an existing task.files key)
// so e.g. Edit("src/auth/Login.ts") maps to the real "src/auth/login.ts" instead of creating duplicate entries.
function canonicalTaskPath(root, rel, task = null) {
  if (!CASE_INSENSITIVE_FS) {
    return rel;
  }
  const abs = join(root, ...rel.split('/'));
  if (existsSync(abs)) {
    try {
      const real = realpathSync.native(abs);
      const fromRoot = normalizePosixPath(relative(root, real));
      if (fromRoot && fromRoot.toLowerCase() === rel.toLowerCase()) {
        return fromRoot;
      }
    } catch {
      // Fall through to task.files match.
    }
  }
  if (task?.files) {
    const fold = rel.toLowerCase();
    const existing = Object.keys(task.files).find((k) => k.toLowerCase() === fold);
    if (existing) {
      return existing;
    }
  }
  return rel;
}

// Lifecycle

export function startTask(root, { name, profile = null, scope = [], externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = requireGuard(root, { externalStateDir, secret, env });
  if (typeof name !== 'string' || name.trim().length < 3) {
    throw new TaskError('INVALID_INPUT', '--name is required (at least 3 characters)');
  }
  const profileName = profile ?? guard.policy.tasks.defaultProfile;
  const budget = guard.policy.tasks.profiles[profileName];
  if (!budget) {
    throw new TaskError('INVALID_INPUT', `Unknown task profile "${profileName}" (available: ${Object.keys(guard.policy.tasks.profiles).join(', ')})`);
  }
  const repo = checkGitRepository(root);
  if (!repo.isGitRepo) {
    throw new TaskError('UNSUPPORTED', `Git repository required for task baselines (${repo.error})`);
  }
  const normalizedScope = scope.map((s) => normalizeGlob(s));
  return withTaskLock(guard.store, () => {
    const index = loadIndex(guard.store);
    if (index.activeTaskId) {
      throw new TaskError(
        'TASK_ALREADY_ACTIVE',
        `Task ${index.activeTaskId} is still active in this worktree. Finish or abandon it first (only one writable task per worktree is supported).`,
      );
    }
    const baseline = captureBaseline(root);
    const id = nextId(index, 'task');
    const session = activeSession(guard);
    const task = {
      id,
      name: name.trim(),
      sessionId: session?.sessionId ?? null,
      worktree: gitWorktreeIdentity(root),
      profile: profileName,
      budget: { ...budget },
      scope: {
        include: normalizedScope.length > 0 ? normalizedScope : [...guard.policy.scope.include, ...(session?.scope ?? [])],
        exclude: [...guard.policy.scope.exclude],
      },
      status: 'ACTIVE',
      completionStatus: null,
      recoveryState: 'NOT_RESTORED',
      createdAt: new Date().toISOString(),
      finishedAt: null,
      policySha256: guard.policySha256,
      baseline: {
        capturedAt: baseline.capturedAt,
        head: baseline.head,
        branch: baseline.branch,
        baselineDigest: baseline.baselineDigest,
        preExistingDirtyCount: Object.keys(baseline.dirtyWorktree).length,
        preExistingUntrackedCount: Object.keys(baseline.untracked).length,
      },
      files: {},
      storedBytes: 0,
      counters: { op: 0, scopeRequest: 0 },
      scopeRequests: [],
      approvals: [],
      recoveries: [],
      stopState: { totalBlocks: 0, blocksByFingerprint: {} },
      endpoint: null,
    };
    saveBaseline(guard.store, id, baseline);
    // Eager capture for explicitly named (non-glob) scope files keeps their task-start bytes exact.
    if (guard.policy.recovery.enabled) {
      for (const pattern of normalizedScope.filter((p) => !/[*?]/.test(p)).slice(0, 50)) {
        const resolved = resolveSafeProjectPath(root, pattern);
        if (resolved.valid && !resolved.internal) {
          const cur = readCurrent(root, resolved.relPath);
          if (cur.available && cur.exists) {
            captureBaselineFor(guard, task, resolved.relPath, { cur, fullBaseline: baseline });
          }
        }
      }
    }
    saveTask(guard.store, task);
    appendLedger(guard.store, id, {
      type: 'task-start',
      name: task.name,
      profile: profileName,
      scope: task.scope,
      head: baseline.head,
      branch: baseline.branch,
      baselineDigest: baseline.baselineDigest,
      policySha256: guard.policySha256,
    });
    index.activeTaskId = id;
    index.tasks.push({ id, name: task.name, status: 'ACTIVE', createdAt: task.createdAt, finishedAt: null });
    saveIndex(guard.store, index);
    return {
      ok: true,
      taskId: id,
      name: task.name,
      profile: profileName,
      budget: task.budget,
      scope: task.scope,
      sessionId: task.sessionId,
      branch: baseline.branch,
      head: baseline.head,
      preExistingDirty: Object.keys(baseline.dirtyWorktree).length,
      preExistingUntracked: Object.keys(baseline.untracked).length,
      recoveryEnabled: guard.policy.recovery.enabled,
    };
  });
}

// Task diff

function inTaskScope(task, rel) {
  const include = [...task.scope.include, ...task.approvals.flatMap((a) => a.paths ?? [])];
  if (include.length === 0) {
    return true;
  }
  return matchesAnyGlob(rel, include) && !matchesAnyGlob(rel, task.scope.exclude);
}

function baselineBytes(guard, baseline) {
  if (!baseline) {
    return { known: false, coverage: 'UNAVAILABLE', reason: 'no pre-write checkpoint (change not observed through a supported tool)' };
  }
  if (baseline.kind === 'ABSENT') {
    return { known: true, exists: false, bytes: null, sha256: null, coverage: 'RECOVERABLE' };
  }
  if (baseline.kind === 'CONTENT') {
    try {
      return { known: true, exists: true, bytes: getObject(guard.store, baseline.object), sha256: baseline.sha256, coverage: 'RECOVERABLE' };
    } catch (error) {
      return { known: false, coverage: 'CORRUPTED', reason: error.message, sha256: baseline.sha256 };
    }
  }
  return { known: false, coverage: baseline.kind, reason: baseline.reason, sha256: baseline.sha256 ?? undefined };
}

function textHasSecret(bytes) {
  return bytes ? containsSecret(bytes) : false;
}

function buildEntry(guard, task, rel, current, { taskId }) {
  const f = task.files[rel] ?? null;
  const base = baselineBytes(guard, f?.baseline ?? null);
  // Edits observed after the last supported agent operation (and not by an observed shell command)
  // are external: the task contribution ends at the last recorded agent state.
  let end = current;
  let externalDrift = null;
  if (f?.lastAgentState && current.available && (current.sha256 ?? null) !== (f.lastAgentState.sha256 ?? null) && !f.shellDrift) {
    if (!f.lastAgentState.exists) {
      end = { exists: false, available: true, bytes: null, sha256: null, mode: null };
      externalDrift = 'SEPARATED';
    } else if (f.lastAgentState.object) {
      try {
        end = { exists: true, available: true, bytes: getObject(guard.store, f.lastAgentState.object), sha256: f.lastAgentState.sha256, mode: current.mode ?? null, object: f.lastAgentState.object };
        externalDrift = 'SEPARATED';
      } catch {
        externalDrift = 'UNSEPARABLE';
      }
    } else {
      externalDrift = 'UNSEPARABLE';
    }
  }
  const baseSha = base.sha256;
  const endSha = end.available ? end.sha256 : end.sha256 ?? undefined;
  const modeChanged = Boolean(
    process.platform !== 'win32' &&
      f?.baseline?.kind === 'CONTENT' &&
      f.baseline.mode != null &&
      end.exists &&
      end.mode != null &&
      f.baseline.mode !== end.mode,
  );
  let netChange = true;
  if (baseSha !== undefined && endSha !== undefined) {
    netChange = (baseSha ?? null) !== (endSha ?? null) || modeChanged;
  }
  const baseExists = base.known ? base.exists : f?.baseline?.kind !== 'ABSENT';
  let kind = 'modified';
  if (base.known && !base.exists && end.exists) {
    kind = 'added';
  } else if (baseExists && !end.exists) {
    kind = 'deleted';
  } else if (!base.known && !f?.baseline) {
    kind = end.exists ? 'changed-unknown-baseline' : 'deleted';
  } else if (modeChanged && (baseSha ?? null) === (endSha ?? null)) {
    kind = 'permission-changed';
  }
  const entry = {
    path: rel,
    kind,
    netChange,
    attribution: f?.attribution ?? (f?.baseline && !netChange ? null : ATTRIBUTION.EXTERNAL),
    unsupportedMutation: Boolean(f?.unsupportedMutation),
    operations: f?.operations ?? [],
    baseline: f?.baseline
      ? { kind: f.baseline.kind, sha256: f.baseline.sha256 ?? null, object: f.baseline.object ?? null, mode: f.baseline.mode ?? null, provenance: f.baseline.provenance ?? null, externalChangeSuspected: Boolean(f.baseline.externalChangeSuspected), note: f.baseline.note ?? f.baseline.reason ?? null }
      : null,
    end: { exists: end.exists, available: end.available, sha256: endSha ?? null, mode: end.mode ?? null, object: end.object ?? null, redacted: Boolean(end.redacted) },
    current: { exists: current.exists, available: current.available, sha256: current.sha256 ?? null },
    externalDrift,
    mixedExternalEdits: Boolean(f?.mixedExternalEdits),
    permissionChanged: modeChanged,
    coverage: netChange ? base.coverage : 'NOT_REQUIRED',
    coverageReason: base.reason ?? null,
    inScope: inTaskScope(task, rel),
    protected: matchesAnyGlob(rel, guard.policy.protectedPaths),
    isTestFile: isTestFilePath(rel),
    isDependencyFile: isDependencyFile(rel),
    isConfigFile: isConfigFile(rel),
    isCodeFile: isCodeFile(rel),
    textual: false,
    redacted: false,
    added: 0,
    removed: 0,
    hunks: [],
    textReason: null,
  };
  if (netChange && base.known && end.available && end.bytes !== undefined) {
    if (textHasSecret(base.bytes) || textHasSecret(end.bytes) || end.redacted) {
      entry.redacted = true;
      entry.textReason = 'credential-shaped content: textual hunks are not stored or displayed; whole-file recovery only';
    } else {
      const delta = buildTextDelta({ taskId, path: rel, baseBytes: base.bytes, endBytes: end.bytes, baseSha: base.sha256, endSha: end.sha256 });
      entry.textual = delta.textual;
      entry.textReason = delta.reason;
      entry.added = delta.added;
      entry.removed = delta.removed;
      entry.hunks = delta.hunks;
      entry.baseEol = delta.baseEol;
      entry.endEol = delta.endEol;
      entry.fallback = delta.fallback;
    }
  } else if (netChange && !base.known) {
    entry.textReason = 'baseline unavailable: no textual delta or recovery for this file';
  }
  return entry;
}

function summarizeEntries(entries) {
  const changed = entries.filter((e) => e.netChange);
  const attributed = changed.filter((e) => e.attribution === ATTRIBUTION.AGENT || e.attribution === ATTRIBUTION.DURING);
  const unattributed = changed.filter((e) => !attributed.includes(e));
  const coverageCounts = {};
  for (const e of changed) {
    coverageCounts[e.coverage] = (coverageCounts[e.coverage] ?? 0) + 1;
  }
  let coverage = 'COMPLETE_FOR_SUPPORTED_TARGETS';
  if (changed.some((e) => e.coverage === 'CORRUPTED')) {
    coverage = 'CORRUPTED';
  } else if (changed.length > 0 && changed.every((e) => e.coverage !== 'RECOVERABLE')) {
    coverage = 'UNAVAILABLE';
  } else if (changed.some((e) => e.coverage !== 'RECOVERABLE')) {
    coverage = 'PARTIAL';
  }
  return {
    filesChanged: changed.length,
    attributedFiles: attributed.length,
    unattributedFiles: unattributed.map((e) => e.path),
    added: attributed.reduce((n, e) => n + e.added, 0),
    removed: attributed.reduce((n, e) => n + e.removed, 0),
    changedLines: attributed.reduce((n, e) => n + e.added + e.removed, 0),
    totalAddedIncludingUnattributed: changed.reduce((n, e) => n + e.added, 0),
    totalRemovedIncludingUnattributed: changed.reduce((n, e) => n + e.removed, 0),
    hunks: changed.reduce((n, e) => n + e.hunks.length, 0),
    deletedFiles: attributed.filter((e) => e.kind === 'deleted').length,
    createdFiles: attributed.filter((e) => e.kind === 'added').length,
    outsideScope: attributed.filter((e) => !e.inScope).map((e) => e.path),
    unattributedOutsideScope: unattributed.filter((e) => !e.inScope).map((e) => e.path),
    protectedPaths: changed.filter((e) => e.protected).map((e) => e.path),
    dependencyChanges: changed.filter((e) => e.isDependencyFile).map((e) => e.path),
    configChanges: changed.filter((e) => e.isConfigFile).map((e) => e.path),
    testChanges: changed.filter((e) => e.isTestFile).map((e) => e.path),
    binaryOrNonTextual: changed.filter((e) => e.coverage === 'RECOVERABLE' && !e.textual).map((e) => e.path),
    hasCodeChanges: attributed.some((e) => e.isCodeFile) || unattributed.some((e) => e.isCodeFile),
    coverage,
    coverageCounts,
  };
}

function pairRenames(entries, gitRenames = []) {
  const byPath = new Map(entries.map((e) => [e.path, e]));
  for (const r of gitRenames) {
    const del = byPath.get(r.from);
    const target = byPath.get(r.to);
    if (del && target && del.netChange && target.netChange && !del.renamedTo && !target.renamedFrom) {
      del.renamedTo = target.path;
      target.renamedFrom = del.path;
    }
  }
  const created = entries.filter((e) => e.netChange && e.kind === 'added' && e.end.sha256);
  for (const del of entries.filter((e) => e.netChange && e.kind === 'deleted' && e.baseline?.sha256 && !e.renamedTo)) {
    const target = created.find((c) => c.end.sha256 === del.baseline.sha256 && !c.renamedFrom);
    if (target) {
      del.renamedTo = target.path;
      target.renamedFrom = del.path;
    }
  }
}

export function taskFingerprint(task, entries, head) {
  return digestObject({
    taskId: task.id,
    head: head ?? null,
    files: entries.map((e) => {
      const state = e.current ?? e.end;
      return [e.path, state.exists ? state.sha256 : null];
    }),
  });
}

// Current-state fingerprint over a path set (fast: hashes files directly, 1 git call for HEAD).
export function currentFingerprintFor(guard, task, paths, { head = undefined, knownShas = null } = {}) {
  const resolvedHead = head !== undefined ? head : runGit(guard.root, ['rev-parse', '--verify', 'HEAD']).stdout?.trim() || null;
  const entries = [...paths].sort().map((p) => {
    if (knownShas && Object.hasOwn(knownShas, p)) {
      const sha = knownShas[p];
      return { path: p, end: { exists: sha !== null, sha256: sha } };
    }
    const cur = readCurrent(guard.root, p);
    return { path: p, end: { exists: cur.exists, sha256: cur.sha256 ?? null } };
  });
  return taskFingerprint(task, entries, resolvedHead);
}

export function computeLiveDelta(guard, task, { filterPaths = null, gitOut = null } = {}) {
  const fullBaseline = loadFullBaseline(guard, task);
  const gitState = listChangedPathsSinceBaseline(guard.root, fullBaseline);
  if (gitOut) {
    Object.assign(gitOut, gitState);
  }
  const paths = new Set(Object.keys(task.files));
  for (const rel of gitState.changedPaths) {
    paths.add(rel);
  }
  const filterSet = filterPaths ? new Set(filterPaths.map(normalizePosixPath)) : null;
  const entries = [];
  const testWeakening = [];
  for (const rel of [...paths].sort()) {
    if (isInternalLlmkitPath(rel) || (filterSet && !filterSet.has(rel))) {
      continue;
    }
    const cur = readCurrent(guard.root, rel);
    const entry = buildEntry(guard, task, rel, cur, { taskId: task.id });
    entries.push(entry);
    if (entry.netChange && entry.isTestFile && entry.textual && entry.hunks.length > 0) {
      const added = entry.hunks.flatMap((h) => h.postimage);
      const removed = entry.hunks.flatMap((h) => h.preimage);
      for (const item of inspectTestWeakening(rel, added, removed)) {
        testWeakening.push({ path: rel, ...item });
      }
    }
  }
  pairRenames(entries, gitState.renames ?? []);
  const summary = summarizeEntries(entries);
  return {
    formatVersion: 1,
    taskId: task.id,
    kind: 'live',
    computedAt: new Date().toISOString(),
    head: gitState.head ?? null,
    branch: gitState.branch ?? null,
    baselineDigest: task.baseline.baselineDigest,
    files: entries,
    summary,
    testWeakening,
    fingerprint: taskFingerprint(task, entries, gitState.head),
  };
}

export function loadTaskDelta(guard, task, opts = {}) {
  if (task.status === 'ACTIVE') {
    return computeLiveDelta(guard, task, opts);
  }
  const delta = loadDelta(guard.store, task.id);
  if (!delta) {
    throw new IntegrityError(`Immutable delta for ${task.id} is missing`);
  }
  return delta;
}

// Verification evidence

export function evidenceSourceFromExitSource(exitSource) {
  if (exitSource === 'host-exit-code' || exitSource === 'native') {
    return 'NATIVE_EXIT_CODE';
  }
  if (exitSource === 'runner-summary-heuristic' || exitSource === 'host-exit-header') {
    return 'RUNNER_SUMMARY_HEURISTIC';
  }
  return 'UNAVAILABLE';
}

function verificationRecords(ledger) {
  return ledger.records.filter((r) => r.type === 'verification');
}

export function summarizeVerification(task, ledger, currentFingerprint, policy) {
  const records = verificationRecords(ledger);
  const categories = ['test', 'build', 'lint', 'typecheck'];
  const result = {};
  for (const category of categories) {
    const rows = records.filter((r) => r.category === category);
    const fresh = rows.filter((r) => r.fingerprint === currentFingerprint && !r.masked);
    const latestFresh = fresh.at(-1) ?? null;
    let status = 'NOT_EXECUTED';
    if (latestFresh) {
      status = latestFresh.passed
        ? 'PASSED'
        : latestFresh.zeroTests
          ? 'ZERO_TESTS_REJECTED'
          : latestFresh.source === 'UNAVAILABLE'
            ? 'EXIT_CODE_UNAVAILABLE'
            : 'FAILED';
    } else if (rows.some((r) => r.passed && !r.masked)) {
      status = category === 'test' ? 'TEST_EVIDENCE_STALE' : 'EVIDENCE_STALE';
    } else if (rows.some((r) => r.masked)) {
      status = 'MASKED_REJECTED';
    } else if (rows.length > 0) {
      status = 'FAILED_OR_UNVERIFIED';
    }
    result[category] = {
      status,
      runs: rows.length,
      latest: latestFresh
        ? {
            command: latestFresh.command,
            exitCode: latestFresh.exitCode,
            source: latestFresh.source,
            at: latestFresh.at,
            summary: latestFresh.outputSummary ?? null,
          }
        : null,
    };
  }
  const manual = records.filter((r) => r.category === 'manual-review' && r.fingerprint === currentFingerprint);
  result.manualReview = { status: manual.length > 0 ? 'RECORDED' : 'NOT_RECORDED', runs: manual.length };
  result.invalidatedByRecovery = ledger.records.some((r) => r.type === 'evidence-invalidated' && r.previousFingerprint && r.previousFingerprint !== currentFingerprint);
  return result;
}

export function recordVerification(root, record, { externalStateDir = null, secret = null, env = process.env, taskId = null } = {}) {
  const guard = loadTaskGuard(root, { externalStateDir, secret, env });
  if (!guard.enabled) {
    return null;
  }
  return withTaskLock(guard.store, () => {
    const index = loadIndex(guard.store);
    const id = taskId ?? index.activeTaskId;
    if (!id) {
      return null;
    }
    const task = loadTask(guard.store, id);
    let fingerprint;
    if (task.status === 'ACTIVE') {
      fingerprint = computeLiveDelta(guard, task).fingerprint;
    } else {
      const delta = loadDelta(guard.store, id);
      fingerprint = currentFingerprintFor(guard, task, delta.files.map((e) => e.path));
    }
    const [appended] = appendLedger(guard.store, id, {
      type: 'verification',
      category: record.category,
      command: redactText(record.command ?? '', 400),
      runner: record.runner ?? null,
      exitCode: record.exitCode ?? null,
      source: record.source,
      passed: Boolean(record.passed) && !record.masked && !record.zeroTests,
      masked: Boolean(record.masked),
      maskingReasons: record.maskingReasons ?? [],
      zeroTests: Boolean(record.zeroTests),
      outputSummary: redactText(record.outputSummary ?? '', 600),
      confidence: record.source === 'NATIVE_EXIT_CODE' ? 'high' : record.source === 'RUNNER_SUMMARY_HEURISTIC' ? 'heuristic' : 'none',
      limitations: record.limitations ?? 'A passing check confirms that command succeeded on this fingerprint; it does not prove absence of bugs.',
      fingerprint,
    });
    return { taskId: id, ...appended };
  });
}

// Run configured (or explicitly provided, recognized test) commands and record native exit codes.
export function runVerification(root, { taskId = null, command = null, categories = null, externalStateDir = null, secret = null, env = process.env, timeoutMs = 30 * 60 * 1000 } = {}) {
  const guard = requireGuard(root, { externalStateDir, secret, env });
  const index = loadIndex(guard.store);
  const targetId = taskId ?? index.activeTaskId;
  if (!targetId) {
    throw new TaskError('INVALID_INPUT', 'No active task to verify; start one with `llmkit-task start` or pass an explicit <task-id>.');
  }
  loadTask(guard.store, targetId); // Validate task exists and integrity holds before running commands.
  const configured = { ...guard.policy.verification.commands };
  if (!configured.test && guard.policy.checks.testCommands.length > 0) {
    configured.test = guard.policy.checks.testCommands[0];
  }
  const jobs = [];
  if (command) {
    const classified = classifyTestCommand(command, guard.policy.checks.testCommands);
    if (!classified) {
      throw new TaskError('INVALID_INPUT', `--command must be a recognized test command (got: ${redactText(command, 120)})`);
    }
    if (classified.masked) {
      throw new TaskError('POLICY_VIOLATION', `Failure-masking test command rejected (${classified.maskingReasons.join(', ')})`);
    }
    jobs.push({ category: 'test', command, runner: classified.runner });
  } else {
    for (const category of categories ?? ['test', 'build', 'lint', 'typecheck']) {
      if (configured[category]) {
        jobs.push({ category, command: configured[category], runner: category === 'test' ? classifyTestCommand(configured[category], guard.policy.checks.testCommands)?.runner ?? 'configured' : 'configured' });
      }
    }
  }
  if (jobs.length === 0) {
    throw new TaskError(
      'UNSUPPORTED',
      'No verification commands configured. Set verification.commands.test (and optionally build/lint/typecheck) in .llmkit/diff-guard.json or pass --command "<test command>".',
    );
  }
  const results = [];
  for (const job of jobs) {
    const started = Date.now();
    const res = spawnSync(job.command, { cwd: root, shell: true, encoding: 'utf8', timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true, env });
    const output = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
    const exitCode = Number.isInteger(res.status) ? res.status : null;
    const parsed = job.category === 'test' ? inspectTestOutput(job.runner, output) : { zeroTests: false };
    const record = recordVerification(
      root,
      {
        category: job.category,
        command: job.command,
        runner: job.runner,
        exitCode,
        source: exitCode === null ? 'UNAVAILABLE' : 'NATIVE_EXIT_CODE',
        passed: exitCode === 0 && !parsed.zeroTests,
        zeroTests: Boolean(parsed.zeroTests),
        outputSummary: output.trim().split(/\r?\n/).slice(-12).join('\n'),
        limitations: res.error ? `process error: ${res.error.message}` : undefined,
      },
      { externalStateDir, secret, env, taskId: targetId },
    );
    results.push({ ...job, exitCode, passed: record?.passed ?? false, zeroTests: Boolean(parsed.zeroTests), durationMs: Date.now() - started, fingerprint: record?.fingerprint });
  }
  return { ok: results.every((r) => r.passed), taskId: targetId, results };
}

// Completion evaluation and reports

function incompleteRecoveries(guard, task) {
  const pending = [];
  for (const id of task.recoveries ?? []) {
    try {
      const journal = loadJournal(guard.store, id);
      if (!['COMPLETED', 'PARTIAL', 'NOOP'].includes(journal.status)) {
        pending.push({ id, status: journal.status });
      }
    } catch (error) {
      pending.push({ id, status: 'UNREADABLE', error: error.message });
    }
  }
  return pending;
}

export function evaluateTask(guard, task, delta, ledger, { currentFingerprint = null } = {}) {
  const findings = [];
  const add = (code, severity, path, message) => findings.push({ code, severity, path, message, evidenceGap: EVIDENCE_GAP_CODES.has(code) });
  const s = delta.summary;
  for (const p of s.outsideScope) {
    add('task-out-of-scope', 'high', p, `"${p}" was changed outside the task scope (${task.scope.include.join(', ') || 'unrestricted'}).`);
  }
  for (const p of s.unattributedFiles) {
    add('task-unattributed-change', 'low', p, `"${p}" changed during the task without supported tool evidence (external editor, background process or unobserved shell).`);
  }
  for (const e of delta.files.filter((x) => x.netChange && (x.externalDrift || x.mixedExternalEdits))) {
    add(
      'task-external-drift',
      'low',
      e.path,
      e.externalDrift === 'UNSEPARABLE' || e.mixedExternalEdits
        ? `"${e.path}" also contains edits made outside supported tools during the task that cannot be separated from the task's contribution; review before recovering it.`
        : `"${e.path}" was edited outside supported tools after the last agent operation; those edits are excluded from the task delta and preserved by recovery when they do not overlap.`,
    );
  }
  for (const p of s.protectedPaths) {
    add('task-protected-path', 'high', p, `Protected path "${p}" changed during the task.`);
  }
  if (guard.policy.checks.dependencyChanges) {
    for (const p of s.dependencyChanges) {
      add('task-dependency-changed', 'medium', p, `Dependency manifest or lockfile "${p}" changed; review required.`);
    }
  }
  const budget = { ...task.budget };
  for (const approval of task.approvals) {
    if (approval.budget) {
      Object.assign(budget, approval.budget);
    }
  }
  if (s.attributedFiles > budget.maxChangedFiles) {
    add('task-budget-files', 'medium', '.', `Task changed ${s.attributedFiles} file(s); ${task.profile} budget allows ${budget.maxChangedFiles}.`);
  }
  if (s.changedLines > budget.maxChangedLines) {
    add('task-budget-lines', 'medium', '.', `Task changed ${s.changedLines} line(s); ${task.profile} budget allows ${budget.maxChangedLines}.`);
  }
  if (s.deletedFiles > budget.maxDeletedFiles) {
    add('task-budget-deletions', 'high', '.', `Task deleted ${s.deletedFiles} file(s); ${task.profile} budget allows ${budget.maxDeletedFiles}.`);
  }
  for (const item of delta.testWeakening ?? []) {
    add('task-test-weakened', 'high', item.path, item.detail);
  }
  if (s.coverage === 'PARTIAL' || s.coverage === 'UNAVAILABLE' || s.coverage === 'CORRUPTED') {
    add('task-coverage-partial', s.coverage === 'CORRUPTED' ? 'high' : 'medium', '.', `Checkpoint coverage is ${s.coverage}: some changes cannot be safely reversed by llmkit.`);
  }
  for (const pending of incompleteRecoveries(guard, task)) {
    add('task-recovery-incomplete', 'high', '.', `Recovery transaction ${pending.id} is ${pending.status}; inspect it with \`llmkit-task recovery show ${pending.id}\`.`);
  }
  const fingerprint = currentFingerprint ?? delta.fingerprint;
  const verification = summarizeVerification(task, ledger, fingerprint, guard.policy);
  const requireTests = task.budget.requireTestEvidence !== false && guard.policy.checks.requireTestEvidence;
  if (requireTests && s.hasCodeChanges) {
    const st = verification.test.status;
    if (st === 'TEST_EVIDENCE_STALE') {
      add('task-stale-test-evidence', 'high', '.', 'TEST_EVIDENCE_STALE: code changed (or was recovered) after the last passing test run; re-run verification.');
    } else if (st === 'MASKED_REJECTED') {
      add('task-masked-test-command', 'high', '.', 'Only failure-masking test commands were recorded; run real unmasked tests.');
    } else if (st === 'FAILED' || st === 'FAILED_OR_UNVERIFIED' || st === 'ZERO_TESTS_REJECTED') {
      add('task-test-failed', 'high', '.', `Latest test evidence for the current fingerprint is ${st}.`);
    } else if (st !== 'PASSED') {
      add('task-missing-test-evidence', 'high', '.', 'Code changed without passing test evidence for the current task fingerprint.');
    }
  }
  for (const [flag, category] of [
    ['requireBuild', 'build'],
    ['requireLint', 'lint'],
    ['requireTypeCheck', 'typecheck'],
  ]) {
    if (guard.policy.verification[flag] && s.hasCodeChanges && verification[category].status !== 'PASSED') {
      add(`task-missing-${category}-evidence`, 'high', '.', `${category} is required but its status is ${verification[category].status}.`);
    }
  }
  const material = findings.filter((f) => f.severity !== 'low');
  let status = 'VERIFIED_FOR_CONFIGURED_CHECKS';
  if (material.some((f) => !f.evidenceGap)) {
    status = 'VIOLATIONS_PENDING';
  } else if (material.length > 0) {
    status = 'UNVERIFIED';
  }
  return { findings, verification, status, budget, fingerprint };
}

// Lightweight active-task scope lookup for Diff Guard PreToolUse so task scope/approvals stay aligned.
export function loadActiveTaskScope(root, { externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = loadTaskGuard(root, { externalStateDir, secret, env });
  if (!guard.enabled) {
    return { active: false };
  }
  try {
    const task = getActiveTask(guard);
    if (!task) {
      return { active: false };
    }
    return {
      active: true,
      taskId: task.id,
      include: [...new Set([...(task.scope?.include ?? []), ...(task.approvals ?? []).flatMap((a) => a.paths ?? [])])],
      exclude: [...(task.scope?.exclude ?? [])],
    };
  } catch (error) {
    return { active: true, integrityError: error.message };
  }
}

// Findings for the Diff Guard evaluator / Stop hook pipeline (no new hook is introduced).
export function collectActiveTaskFindings(root, { externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = loadTaskGuard(root, { externalStateDir, secret, env });
  if (!guard.enabled) {
    return { active: false };
  }
  try {
    const task = getActiveTask(guard);
    if (!task) {
      return { active: false, enabled: true };
    }
    const fullBaseline = loadFullBaseline(guard, task);
    const delta = computeLiveDelta(guard, task);
    const ledger = loadLedger(guard.store, task.id);
    const evaluation = evaluateTask(guard, task, delta, ledger);
    return { active: true, task, fullBaseline, delta, evaluation, mode: effectiveMode(guard), guard };
  } catch (error) {
    return { active: true, integrityError: error.message };
  }
}

export function updateTaskStopState(root, taskId, nextStop, { externalStateDir = null, secret = null } = {}) {
  const store = openTaskStore(root, { externalStateDir, secret });
  withTaskLock(store, () => {
    const task = loadTask(store, taskId);
    task.stopState = nextStop;
    saveTask(store, task);
  });
}

function captureEndpoint(guard, task, delta) {
  const files = {};
  for (const entry of delta.files) {
    const cur = readCurrent(guard.root, entry.path);
    if (!cur.available) {
      files[entry.path] = { exists: cur.exists, available: false, sha256: null, object: null, reason: cur.reason };
    } else if (!cur.exists) {
      files[entry.path] = { exists: false, available: true, sha256: null, object: null };
    } else if (isSensitivePath(entry.path) || cur.nlink > 1 || containsSecret(cur.bytes) || cur.size > guard.policy.checkpoints.maxFileBytes) {
      files[entry.path] = { exists: true, available: true, sha256: cur.sha256, object: null, redacted: isSensitivePath(entry.path) || containsSecret(cur.bytes), mode: cur.mode };
    } else {
      files[entry.path] = { exists: true, available: true, sha256: cur.sha256, object: putObject(guard.store, cur.bytes).sha, mode: cur.mode };
    }
    if (!entry.externalDrift) {
      entry.end = { ...entry.end, object: files[entry.path].object ?? null, redacted: Boolean(files[entry.path].redacted) };
    }
    if (files[entry.path].redacted && !entry.externalDrift) {
      entry.hunks = [];
      entry.textual = false;
      entry.redacted = true;
    }
  }
  return files;
}

export function finishTask(root, { abandon = false, reason = null, externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = requireGuard(root, { externalStateDir, secret, env });
  return withTaskLock(guard.store, () => {
    const index = loadIndex(guard.store);
    if (!index.activeTaskId) {
      throw new TaskError('INVALID_INPUT', 'No active task in this worktree.');
    }
    const task = loadTask(guard.store, index.activeTaskId);
    const delta = computeLiveDelta(guard, task);
    const ledger = loadLedger(guard.store, task.id);
    const evaluation = evaluateTask(guard, task, delta, ledger);
    const endpointFiles = captureEndpoint(guard, task, delta);
    const frozen = { ...delta, kind: 'endpoint', findings: evaluation.findings, verification: evaluation.verification, completionStatus: evaluation.status };
    const deltaDigest = saveDelta(guard.store, task.id, frozen);
    task.status = abandon ? 'ABANDONED' : 'COMPLETED';
    task.completionStatus = evaluation.status;
    task.finishedAt = new Date().toISOString();
    task.endpoint = { capturedAt: task.finishedAt, files: endpointFiles, deltaDigest, fingerprint: delta.fingerprint, head: delta.head, branch: delta.branch };
    task.abandonReason = abandon ? reason ?? null : null;
    if (delta.summary.filesChanged > 0 && delta.summary.coverage === 'UNAVAILABLE') {
      task.recoveryState = 'RECOVERY_UNAVAILABLE';
    }
    saveTask(guard.store, task);
    appendLedger(guard.store, task.id, {
      type: abandon ? 'task-abandon' : 'task-finish',
      completionStatus: evaluation.status,
      deltaDigest,
      fingerprint: delta.fingerprint,
      findings: evaluation.findings.map((f) => f.code),
      reason: reason ?? null,
    });
    index.activeTaskId = null;
    const row = index.tasks.find((t) => t.id === task.id);
    if (row) {
      row.status = task.status;
      row.finishedAt = task.finishedAt;
    }
    saveIndex(guard.store, index);
    return { ok: true, taskId: task.id, status: task.status, completionStatus: evaluation.status, findings: evaluation.findings, summary: delta.summary, verification: evaluation.verification, deltaDigest };
  });
}

export function recomputeRecoveryState(guard, task, delta) {
  const targets =
    task.status === 'ACTIVE'
      ? Object.entries(task.files)
          .filter(([, f]) => f.attribution === ATTRIBUTION.AGENT || f.attribution === ATTRIBUTION.DURING)
          .map(([path, f]) => ({ path, baseline: f.baseline ?? null }))
      : delta.files.filter((e) => e.netChange).map((e) => ({ path: e.path, baseline: e.baseline }));
  if (targets.length === 0) {
    return task.recoveryState;
  }
  const known = (b) => b && (b.kind === 'CONTENT' || b.kind === 'ABSENT');
  if (!targets.some((x) => known(x.baseline))) {
    return 'RECOVERY_UNAVAILABLE';
  }
  if ((task.recoveries ?? []).length === 0) {
    return 'NOT_RESTORED';
  }
  let restored = 0;
  for (const x of targets) {
    if (!known(x.baseline)) {
      continue;
    }
    const cur = readCurrent(guard.root, x.path);
    const baseSha = x.baseline.kind === 'ABSENT' ? null : x.baseline.sha256;
    if (cur.available && (cur.sha256 ?? null) === baseSha && cur.exists === (x.baseline.kind !== 'ABSENT')) {
      restored++;
    }
  }
  return restored === targets.length ? 'FULLY_RESTORED' : 'PARTIALLY_RESTORED';
}

export function buildTaskReport(root, { taskId = null, externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = requireGuard(root, { externalStateDir, secret, env });
  const id = resolveTaskId(guard, taskId);
  const task = loadTask(guard.store, id);
  const delta = loadTaskDelta(guard, task);
  const ledger = loadLedger(guard.store, id);
  const currentFingerprint = task.status === 'ACTIVE' ? delta.fingerprint : currentFingerprintFor(guard, task, delta.files.map((e) => e.path));
  const evaluation = evaluateTask(guard, task, delta, ledger, { currentFingerprint });
  const operations = ledger.records.filter((r) => r.type === 'operation');
  const mutations = operations.filter((r) => r.phase !== 'pre' && Object.entries(r.post ?? {}).some(([p, sha]) => (r.pre?.[p] ?? null) !== sha));
  const recoveries = [];
  let revertedHunks = 0;
  for (const rid of task.recoveries ?? []) {
    try {
      const j = loadJournal(guard.store, rid);
      recoveries.push({ id: rid, status: j.status, planId: j.planId, files: j.items.length });
      revertedHunks += j.items.filter((i) => i.status === 'VERIFIED').reduce((n, i) => n + (i.selectedHunks?.length ?? 0), 0);
    } catch (error) {
      recoveries.push({ id: rid, status: 'UNREADABLE', error: error.message });
    }
  }
  let storageBytes = 0;
  const objects = new Set();
  for (const f of Object.values(task.files)) {
    if (f.baseline?.object) {
      objects.add(f.baseline.object);
    }
  }
  for (const f of Object.values(task.endpoint?.files ?? {})) {
    if (f.object) {
      objects.add(f.object);
    }
  }
  for (const sha of objects) {
    try {
      storageBytes += lstatSync(join(guard.store.stateDir, 'objects', sha.slice(0, 2), `${sha}.gz`)).size;
    } catch {
      // Missing objects are reported through coverage diagnostics.
    }
  }
  const unknownMutations = ledger.records.filter((r) => r.type === 'unknown-mutation').length;
  const recoveryState = task.status === 'ACTIVE' || (task.recoveries ?? []).length > 0 ? recomputeRecoveryState(guard, task, delta) : task.recoveryState;
  return {
    taskId: id,
    name: task.name,
    sessionId: task.sessionId,
    profile: task.profile,
    status: task.status,
    completionStatus: task.status === 'ACTIVE' ? evaluation.status : evaluation.status,
    completionStatusAtFinish: task.completionStatus,
    recoveryState,
    createdAt: task.createdAt,
    finishedAt: task.finishedAt,
    deltaKind: delta.kind,
    scope: { include: task.scope.include, approvals: task.approvals.length, pendingRequests: task.scopeRequests.filter((r) => r.status === 'PENDING').length },
    summary: delta.summary,
    budget: evaluation.budget,
    activity: {
      supportedOperations: operations.filter((r) => r.phase === 'pre' || r.phase === 'post-only').length,
      observedMutations: mutations.length,
      distinctTouchedPaths: Object.keys(task.files).length,
      unknownShellMutations: unknownMutations,
    },
    recovery: {
      checkpointedFiles: Object.values(task.files).filter((f) => f.baseline?.kind === 'CONTENT' || f.baseline?.kind === 'ABSENT').length,
      recoverableHunks: delta.files.filter((e) => e.netChange && e.coverage === 'RECOVERABLE').reduce((n, e) => n + e.hunks.length, 0),
      revertedHunks,
      transactions: recoveries,
      pendingConflicts: incompleteRecoveries(guard, task).length,
    },
    verification: evaluation.verification,
    evidenceFingerprint: currentFingerprint,
    findings: evaluation.findings,
    storageBytes,
    note: 'VERIFIED_FOR_CONFIGURED_CHECKS means the configured checks passed on the current fingerprint; it does not prove the software is bug-free.',
  };
}

export function listTasks(root, opts = {}) {
  const guard = requireGuard(root, opts);
  const index = loadIndex(guard.store);
  return { activeTaskId: index.activeTaskId, tasks: index.tasks };
}

export function showTask(root, { taskId = null, ...opts } = {}) {
  const guard = requireGuard(root, opts);
  const task = loadTask(guard.store, resolveTaskId(guard, taskId));
  const full = loadFullBaseline(guard, task);
  const { baseline, ...rest } = task;
  return {
    ...rest,
    baseline: { head: full.head, branch: full.branch, preExistingDirty: Object.keys(full.dirtyWorktree ?? {}), preExistingUntracked: Object.keys(full.untracked ?? {}), baselineDigest: full.baselineDigest },
  };
}

// Scope expansion (agent requests; developer approves)

export function requestScopeExpansion(root, { paths = [], reason, maxChangedFiles = null, maxChangedLines = null, externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = requireGuard(root, { externalStateDir, secret, env });
  if (!reason || reason.trim().length < 3) {
    throw new TaskError('INVALID_INPUT', '--reason is required');
  }
  if (paths.length === 0 && maxChangedFiles === null && maxChangedLines === null) {
    throw new TaskError('INVALID_INPUT', 'Request at least one --path or a budget change (--max-files / --max-lines)');
  }
  if (maxChangedFiles !== null && (!Number.isInteger(maxChangedFiles) || maxChangedFiles < 0)) {
    throw new TaskError('INVALID_INPUT', '--max-files must be a non-negative integer');
  }
  if (maxChangedLines !== null && (!Number.isInteger(maxChangedLines) || maxChangedLines < 0)) {
    throw new TaskError('INVALID_INPUT', '--max-lines must be a non-negative integer');
  }
  const normalized = paths.map((p) => normalizeGlob(p));
  return withTaskLock(guard.store, () => {
    const index = loadIndex(guard.store);
    if (!index.activeTaskId) {
      throw new TaskError('INVALID_INPUT', 'No active task');
    }
    const task = loadTask(guard.store, index.activeTaskId);
    const delta = computeLiveDelta(guard, task);
    task.counters.scopeRequest = (task.counters.scopeRequest ?? 0) + 1;
    const request = {
      id: `scope-${String(task.counters.scopeRequest).padStart(3, '0')}`,
      taskId: task.id,
      status: 'PENDING',
      requestedAt: new Date().toISOString(),
      reason: reason.trim(),
      paths: normalized,
      existingScope: [...task.scope.include],
      requestedScope: [...new Set([...task.scope.include, ...normalized])],
      budget: {
        ...(maxChangedFiles !== null ? { maxChangedFiles } : {}),
        ...(maxChangedLines !== null ? { maxChangedLines } : {}),
      },
      currentBudget: { ...task.budget },
      diffSummary: { filesChanged: delta.summary.filesChanged, changedLines: delta.summary.changedLines, outsideScope: delta.summary.outsideScope },
    };
    request.digest = digestObject(request);
    task.scopeRequests.push(request);
    saveTask(guard.store, task);
    appendLedger(guard.store, task.id, { type: 'scope-request', requestId: request.id, digest: request.digest, paths: normalized, budget: request.budget });
    return { ok: true, request, approvalCommand: `llmkit-task scope approve ${request.id} --confirm ${request.digest.slice(7, 19)}` };
  });
}

export function approveScopeExpansion(root, { requestId, confirm = null, externalStateDir = null, secret = null, env = process.env } = {}) {
  refuseInsideAgent('Scope approval', env);
  const guard = requireGuard(root, { externalStateDir, secret, env });
  return withTaskLock(guard.store, () => {
    const index = loadIndex(guard.store);
    if (!index.activeTaskId) {
      throw new TaskError('INVALID_INPUT', 'No active task');
    }
    const task = loadTask(guard.store, index.activeTaskId);
    const request = task.scopeRequests.find((r) => r.id === requestId);
    if (!request) {
      throw new TaskError('INVALID_INPUT', `Unknown scope request ${requestId} for ${task.id}`);
    }
    if (request.status !== 'PENDING') {
      throw new TaskError('INVALID_INPUT', `Scope request ${requestId} is ${request.status}`);
    }
    const { digest, ...body } = request;
    if (digestObject(body) !== digest) {
      throw new IntegrityError(`Scope request ${requestId} was modified after it was recorded`);
    }
    if (confirm !== digest.slice(7, 19)) {
      throw new TaskError('AUTHORIZATION_REFUSED', `--confirm must match the request token shown at request time (${requestId}).`);
    }
    request.status = 'APPROVED';
    request.approvedAt = new Date().toISOString();
    task.approvals.push({ requestId, paths: request.paths, budget: Object.keys(request.budget).length ? request.budget : null, approvedAt: request.approvedAt });
    saveTask(guard.store, task);
    appendLedger(guard.store, task.id, { type: 'scope-approval', requestId, digest, paths: request.paths, budget: request.budget });
    return { ok: true, taskId: task.id, requestId, scope: [...task.scope.include, ...task.approvals.flatMap((a) => a.paths ?? [])] };
  });
}

// Hook integration (PreToolUse capture and PostToolUse attribution)

const READ_ONLY_COMMANDS = new Set([
  'ls', 'dir', 'cat', 'type', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'ag', 'pwd', 'cd', 'echo', 'printf',
  'wc', 'sort', 'uniq', 'diff', 'cmp', 'which', 'where', 'whoami', 'date', 'env', 'printenv', 'stat', 'file', 'tree', 'du', 'df',
  'get-content', 'gc', 'get-childitem', 'gci', 'select-string', 'sls', 'test-path', 'get-item', 'gi', 'measure-object', 'get-location',
  'write-output', 'write-host', 'resolve-path', 'get-command', 'llmkit-diff', 'llmkit-task', 'true', 'false', 'exit',
]);
const READ_ONLY_GIT = new Set(['status', 'diff', 'log', 'show', 'rev-parse', 'ls-files', 'blame', 'grep', 'describe', 'shortlog', 'cat-file', 'reflog']);

export function classifyShellCommand(command) {
  if (typeof command !== 'string' || !command.trim()) {
    return { kind: 'read-only', reason: 'empty' };
  }
  // Command or process substitution can hide arbitrary mutations inside read-only commands (e.g. `echo $(rm ...)`).
  if (/\$\(|`|<\(|>\(/.test(command)) {
    return { kind: 'unknown-mutating', reason: 'command or process substitution may mutate files' };
  }
  const withoutSafeRedirects = command.replace(/\d?>\s*(?:\/dev\/null|\$null|nul)\b/gi, ' ').replace(/2>&1/g, ' ');
  if (/(?:^|[^<>\d])>{1,2}/.test(withoutSafeRedirects)) {
    return { kind: 'unknown-mutating', reason: 'output redirection to a file' };
  }
  // Only classify as pure verification when the test command is NOT masked or chained with post-test commands.
  const testCmd = classifyTestCommand(command);
  if (testCmd && !testCmd.masked) {
    return { kind: 'verification', reason: 'recognized test command' };
  }
  for (const segment of withoutSafeRedirects.split(/&&|\|\||[;|\n]/)) {
    const words = segment.trim().split(/\s+/).filter(Boolean);
    if (words.length === 0) {
      continue;
    }
    const cmd = words[0].replaceAll('\\', '/').split('/').at(-1).replace(/\.(?:exe|cmd|bat|ps1)$/i, '').toLowerCase();
    if (cmd === 'git') {
      const sub = words.slice(1).find((w) => !w.startsWith('-'))?.toLowerCase();
      if (!sub || READ_ONLY_GIT.has(sub)) {
        continue;
      }
      const rest = words.slice(words.findIndex((w) => w.toLowerCase() === sub) + 1);
      if (sub === 'config' && rest.some((w) => /^--(?:get|get-all|get-regexp|list)$|^-l$/.test(w)) && !rest.some((w) => /^--(?:unset|unset-all|add|replace-all|remove-section|rename-section)$/.test(w))) {
        continue;
      }
      if (sub === 'remote' && !rest.some((w) => /^(?:add|remove|rm|rename|set-url|set-head|set-branches|prune|update)$/i.test(w))) {
        continue;
      }
      if (sub === 'tag' && (rest.length === 0 || rest.some((w) => /^-(?:l|v)$|^--(?:list|verify)$/.test(w))) && !rest.some((w) => /^-(?:d|a|s|f)$|^--(?:delete|annotate|sign|force)$/.test(w))) {
        continue;
      }
      if (sub === 'branch' && !rest.some((w) => /^-(?:d|D|m|M|c|C|f)$|^--(?:delete|move|copy|force)$/.test(w)) && rest.every((w) => w.startsWith('-'))) {
        continue;
      }
      return { kind: 'unknown-mutating', reason: `git ${sub}` };
    }
    if (cmd === 'find' && words.some((w) => /^-(?:delete|exec|execdir|ok)$/.test(w))) {
      return { kind: 'unknown-mutating', reason: 'find with -delete/-exec' };
    }
    if (!READ_ONLY_COMMANDS.has(cmd) && cmd !== 'find') {
      return { kind: 'unknown-mutating', reason: `"${cmd}" may write to unpredictable targets` };
    }
  }
  return { kind: 'read-only', reason: 'read-only command allowlist' };
}

export function taskPreToolUse(root, { tool, paths = [], command = null, hookEventId = null }, { externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = loadTaskGuard(root, { externalStateDir, secret, env });
  if (!guard.enabled) {
    return { active: false, decision: 'allow', violations: [] };
  }
  const mode = effectiveMode(guard);
  return withTaskLock(guard.store, () => {
    const index = loadIndex(guard.store);
    if (!index.activeTaskId) {
      return { active: true, taskId: null, decision: 'allow', violations: [], note: 'Task Guard enabled but no active task: changes are not task-tracked.' };
    }
    const task = loadTask(guard.store, index.activeTaskId);
    const violations = [];
    if (command !== null) {
      const classified = classifyShellCommand(command);
      if (classified.kind === 'unknown-mutating') {
        const block = guard.policy.tasks.unknownMutationPolicy === 'block';
        violations.push({
          code: 'task-unknown-mutation',
          severity: 'medium',
          path: '.',
          message: block
            ? `Task ${task.id}: shell command blocked pending authorization (${classified.reason}); use a supported edit tool so llmkit can capture a pre-write checkpoint.`
            : `Task ${task.id}: shell command may modify files without pre-write capture (${classified.reason}); recovery coverage will be marked partial for affected files.`,
          blocking: block,
        });
      }
      const blocking = violations.some((v) => v.blocking);
      return { active: true, taskId: task.id, decision: blocking ? 'deny' : violations.length && mode !== 'observe' ? 'warn' : 'allow', violations };
    }

    const rels = [];
    for (const raw of paths) {
      const resolved = resolveSafeProjectPath(root, raw);
      if (!resolved.valid || resolved.internal || resolved.relPath === '.') {
        continue;
      }
      rels.push(canonicalTaskPath(root, resolved.relPath, task));
    }
    let touched = Object.values(task.files).filter((f) => f.attribution === ATTRIBUTION.AGENT || f.attribution === ATTRIBUTION.DURING).length;
    const budget = { ...task.budget, ...Object.assign({}, ...task.approvals.map((a) => a.budget ?? {})) };
    for (const rel of rels) {
      if (!inTaskScope(task, rel)) {
        violations.push({ code: 'task-out-of-scope', severity: 'high', path: rel, message: `Task ${task.id}: "${rel}" is outside the task scope (${task.scope.include.join(', ')}). Request expansion with \`llmkit-task scope request\`.`, blocking: mode === 'strict' });
      }
      const already = task.files[rel]?.attribution === ATTRIBUTION.AGENT || task.files[rel]?.attribution === ATTRIBUTION.DURING;
      if (!already) {
        touched++;
        if (touched > budget.maxChangedFiles) {
          violations.push({ code: 'task-budget-files', severity: 'medium', path: rel, message: `Task ${task.id}: editing "${rel}" would touch ${touched} files; the ${task.profile} budget allows ${budget.maxChangedFiles}.`, blocking: mode === 'strict' });
        }
      }
    }
    if (violations.some((v) => v.blocking)) {
      return { active: true, taskId: task.id, decision: 'deny', violations };
    }
    if (hookEventId && loadLedger(guard.store, task.id).records.some((r) => r.type === 'operation' && r.phase === 'pre' && r.hookEventId === hookEventId)) {
      return { active: true, taskId: task.id, decision: violations.length && mode !== 'observe' ? 'warn' : 'allow', violations, deduplicated: true };
    }
    const captured = [];
    const failures = [];
    const pre = {};
    const preObjects = {};
    task.counters.op = (task.counters.op ?? 0) + 1;
    const opId = `op-${String(task.counters.op).padStart(3, '0')}`;
    let fullBaseline = null;
    for (const rel of rels) {
      const cur = readCurrent(root, rel);
      pre[rel] = cur.available ? cur.sha256 ?? null : null;
      const known = task.files[rel];
      if (known?.lastAgentState && !known.shellDrift && (known.lastKnownSha ?? null) !== (pre[rel] ?? null)) {
        // Someone edited the file between two agent operations; those edits become inseparable from the next state.
        known.mixedExternalEdits = true;
      }
      if (guard.policy.recovery.enabled) {
        const hadBaseline = Boolean(task.files[rel]?.baseline);
        if (!hadBaseline && !fullBaseline) {
          fullBaseline = loadFullBaseline(guard, task);
        }
        const baseline = captureBaselineFor(guard, task, rel, { opId, cur, fullBaseline });
        if (!hadBaseline) {
          if (baseline.kind === 'CONTENT' || baseline.kind === 'ABSENT') {
            captured.push(rel);
          } else {
            failures.push({ path: rel, kind: baseline.kind, reason: baseline.reason });
          }
        }
        if (guard.policy.checkpoints.history) {
          preObjects[rel] = historyObject(guard, task, rel, cur);
        }
      } else if (!task.files[rel]) {
        task.files[rel] = { baseline: null, operations: [], lastKnownSha: pre[rel] };
      }
    }
    if (failures.length > 0) {
      violations.push({
        code: 'checkpoint-capture-failed',
        severity: 'medium',
        path: failures.map((f) => f.path).join(', '),
        message: `Pre-write checkpoint unavailable for ${failures.map((f) => `${f.path} (${f.kind})`).join(', ')}; these files cannot be recovered by llmkit.`,
        blocking: guard.policy.checkpoints.captureFailure === 'block',
      });
    }
    const blocking = violations.some((v) => v.blocking);
    if (!blocking) {
      saveTask(guard.store, task);
      appendLedger(guard.store, task.id, {
        type: 'operation',
        phase: 'pre',
        opId,
        hookEventId,
        tool,
        declaredPaths: paths.map((p) => String(p)),
        paths: rels,
        pre,
        ...(guard.policy.checkpoints.history ? { preObjects } : {}),
        scope: rels.map((r) => ({ path: r, inScope: inTaskScope(task, r) })),
        coverage: failures.length ? 'PARTIAL' : 'COMPLETE_FOR_SUPPORTED_TARGETS',
      });
    }
    return { active: true, taskId: task.id, opId, decision: blocking ? 'deny' : violations.length && mode !== 'observe' ? 'warn' : 'allow', violations, captured, failures };
  });
}

export function taskPostToolUse(root, { tool, paths = null, command = null, hookEventId = null, outcome = null }, { externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = loadTaskGuard(root, { externalStateDir, secret, env });
  if (!guard.enabled) {
    return { active: false };
  }
  return withTaskLock(guard.store, () => {
    const index = loadIndex(guard.store);
    if (!index.activeTaskId) {
      return { active: true, taskId: null };
    }
    const task = loadTask(guard.store, index.activeTaskId);
    const notes = [];
    if (Array.isArray(paths)) {
      const ledger = loadLedger(guard.store, task.id);
      const rels = paths
        .map((p) => resolveSafeProjectPath(root, p))
        .filter((r) => r.valid && !r.internal && r.relPath !== '.')
        .map((r) => canonicalTaskPath(root, r.relPath, task));
      const posted = new Set(ledger.records.filter((r) => r.type === 'operation' && r.phase === 'post').map((r) => r.opId));
      const preOp =
        (hookEventId && ledger.records.find((r) => r.type === 'operation' && r.phase === 'pre' && r.hookEventId === hookEventId)) ||
        [...ledger.records].reverse().find((r) => r.type === 'operation' && r.phase === 'pre' && !posted.has(r.opId) && r.tool === tool && rels.every((p) => r.paths.includes(p)));
      if (preOp && posted.has(preOp.opId)) {
        return { active: true, taskId: task.id, deduplicated: true };
      }
      const post = {};
      const postObjects = {};
      for (const rel of rels) {
        const cur = readCurrent(root, rel);
        post[rel] = cur.available ? cur.sha256 ?? null : null;
        const f = task.files[rel] ?? { baseline: null, operations: [] };
        const before = preOp?.pre?.[rel];
        if (!preOp && !f.baseline) {
          f.baseline = { kind: 'UNAVAILABLE', reason: 'no PreToolUse capture was observed for this write', capturedAt: new Date().toISOString() };
        }
        if ((before ?? null) !== (post[rel] ?? null) || !preOp) {
          f.attribution = ATTRIBUTION.AGENT;
        }
        const opRef = preOp?.opId ?? `post-${hookEventId ?? 'unknown'}`;
        if (!f.operations.includes(opRef)) {
          f.operations.push(opRef);
        }
        f.lastKnownSha = post[rel];
        // Keep the last observed agent state (when recovery is enabled) so later external edits stay separable.
        const agentState = guard.policy.recovery.enabled || guard.policy.checkpoints.history ? historyObject(guard, task, rel, cur) : null;
        if (agentState) {
          f.lastAgentState = { exists: agentState.exists, sha256: agentState.sha256 ?? null, object: agentState.object ?? null };
        }
        f.shellDrift = false;
        task.files[rel] = f;
        if (guard.policy.checkpoints.history) {
          postObjects[rel] = agentState;
        }
      }
      saveTask(guard.store, task);
      appendLedger(guard.store, task.id, {
        type: 'operation',
        phase: preOp ? 'post' : 'post-only',
        opId: preOp?.opId ?? null,
        hookEventId,
        tool,
        paths: rels,
        pre: preOp?.pre ?? null,
        post,
        ...(guard.policy.checkpoints.history ? { postObjects } : {}),
        outcome: outcome ?? 'completed',
        coverage: preOp ? preOp.coverage : 'UNAVAILABLE',
      });
      if (!preOp) {
        notes.push(`Task ${task.id}: write observed without a pre-write checkpoint; recovery is unavailable for ${rels.join(', ')}.`);
      }
      return { active: true, taskId: task.id, notes };
    }
    if (typeof command === 'string') {
      const classified = classifyShellCommand(command);
      if (classified.kind === 'read-only') {
        return { active: true, taskId: task.id, notes };
      }
      const gitState = listChangedPathsSinceBaseline(root, loadFullBaseline(guard, task));
      const affected = [];
      for (const p of gitState.changedPaths) {
        if (isInternalLlmkitPath(p)) {
          continue;
        }
        const cur = readCurrent(root, p);
        const f = task.files[p];
        if (!f) {
          task.files[p] = {
            baseline: { kind: 'UNAVAILABLE', reason: 'changed by a shell command without pre-write capture', capturedAt: new Date().toISOString() },
            attribution: ATTRIBUTION.DURING,
            unsupportedMutation: true,
            operations: [],
            lastKnownSha: cur.sha256 ?? null,
          };
          affected.push(p);
        } else if ((cur.sha256 ?? null) !== (f.lastKnownSha ?? null)) {
          f.unsupportedMutation = true;
          f.shellDrift = true;
          f.attribution = f.attribution ?? ATTRIBUTION.DURING;
          f.lastKnownSha = cur.sha256 ?? null;
          affected.push(p);
        }
      }
      if (affected.length > 0) {
        saveTask(guard.store, task);
        appendLedger(guard.store, task.id, {
          type: 'unknown-mutation',
          hookEventId,
          tool,
          command: redactText(command, 300),
          classification: classified,
          paths: affected,
          coverage: 'PARTIAL',
        });
        notes.push(
          `Task ${task.id}: ${affected.length} file(s) changed by a shell command without supported pre-write capture (${affected.slice(0, 5).join(', ')}). ` +
            'They are attributed as OBSERVED_DURING_TASK; files without an earlier checkpoint cannot be recovered by llmkit.',
        );
      }
      return { active: true, taskId: task.id, notes };
    }
    return { active: true, taskId: task.id, notes };
  });
}

export function randomSuffix() {
  return randomBytes(3).toString('hex');
}
