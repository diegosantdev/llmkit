// Diff Guard policy validation, portable glob matching and defaults.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const MODES = ['observe', 'warn', 'strict'];

export const ALWAYS_PROTECTED_PATTERNS = ['.llmkit', '.llmkit/**'];

export const DEFAULT_POLICY = Object.freeze({
  enabled: true,
  mode: 'warn',
  scope: {
    enforce: true,
    requireApprovalForExpansion: true,
    include: [],
    exclude: [],
  },
  limits: {
    maxChangedFiles: 15,
    maxDeletedFiles: 0,
    maxChangedLines: 500,
  },
  protectedPaths: ['.env', '.env.*', '.github/workflows/**', 'package.json'],
  checks: {
    secrets: true,
    dependencyChanges: true,
    testDeletion: true,
    configChanges: true,
    branchChanges: true,
    requireTestEvidence: true,
    testCommands: [],
  },
  completion: {
    maxStopBlocksPerFingerprint: 2,
    maxTotalStopBlocks: 5,
  },
  autoRollback: false,
});

export function normalizePosixPath(input) {
  if (typeof input !== 'string') {
    return '';
  }
  let p = input.replaceAll('\\', '/').trim();
  while (p.startsWith('./')) {
    p = p.slice(2);
  }
  p = p.replace(/\/{2,}/g, '/');
  if (p.length > 1 && p.endsWith('/')) {
    p = p.slice(0, -1);
  }
  return p;
}

export function normalizeGlob(pattern) {
  if (typeof pattern !== 'string') {
    throw new Error('Glob pattern must be a non-empty string');
  }
  const trimmed = pattern.trim();
  if (!trimmed) {
    throw new Error('Glob pattern must be a non-empty string');
  }
  const hasTrailingSlash = /[\\/]$/.test(trimmed);
  let normalized = normalizePosixPath(trimmed);
  if (normalized.startsWith('/') || /^[a-z]:/i.test(normalized) || normalized.split('/').includes('..')) {
    throw new Error(`Unsafe relative pattern: ${pattern}`);
  }
  if (hasTrailingSlash && !normalized.endsWith('/**')) {
    normalized = `${normalized}/**`;
  }
  return normalized;
}

function globToRegExp(pattern) {
  const norm = normalizePosixPath(pattern);
  let re = '^';
  let i = 0;
  while (i < norm.length) {
    const c = norm[i];
    if (c === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 3;
          continue;
        }
        re += '.*';
        i += 2;
        continue;
      }
      re += '[^/]*';
      i += 1;
      continue;
    }
    if (c === '?') {
      re += '[^/]';
      i += 1;
      continue;
    }
    if ('\\^$.|+()[]{}'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
    i += 1;
  }
  re += '$';
  // Match case-insensitively on Windows paths where filesystem lookup is case-insensitive.
  return new RegExp(re, process.platform === 'win32' ? 'i' : '');
}

export function matchGlob(relPath, pattern) {
  const path = normalizePosixPath(relPath);
  const pat = normalizePosixPath(pattern);
  if (!path || !pat) {
    return false;
  }
  if (globToRegExp(pat).test(path)) {
    return true;
  }
  // Treat a directory pattern like "src/auth" as matching files underneath it too.
  if (!/[*?]/.test(pat) && globToRegExp(`${pat}/**`).test(path)) {
    return true;
  }
  return false;
}

export function matchesAnyGlob(relPath, patterns = []) {
  return patterns.some((pattern) => matchGlob(relPath, pattern));
}

export function isInternalLlmkitPath(relPath) {
  const norm = normalizePosixPath(relPath);
  if (!norm) {
    return false;
  }
  const lower = process.platform === 'win32' ? norm.toLowerCase() : norm;
  return lower === '.llmkit' || lower.startsWith('.llmkit/');
}

function assertBoolean(value, name) {
  if (typeof value !== 'boolean') {
    throw new Error(`${name} must be a boolean`);
  }
  return value;
}

function assertNonNegativeInt(value, name) {
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function assertStringArray(value, name, { glob = false } = {}) {
  if (!Array.isArray(value) || !value.every((item) => typeof item === 'string' && item.trim().length > 0)) {
    throw new Error(`${name} must be an array of non-empty strings`);
  }
  return glob ? value.map((item) => normalizeGlob(item)) : value.map((item) => item.trim());
}

export function validatePolicy(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Diff Guard policy must be a JSON object');
  }
  const enabled = raw.enabled === undefined ? DEFAULT_POLICY.enabled : assertBoolean(raw.enabled, 'enabled');
  const mode = raw.mode === undefined ? DEFAULT_POLICY.mode : raw.mode;
  if (!MODES.includes(mode)) {
    throw new Error(`mode must be one of: ${MODES.join(', ')}`);
  }

  const rawScope = raw.scope ?? {};
  if (typeof rawScope !== 'object' || Array.isArray(rawScope)) {
    throw new Error('scope must be an object');
  }
  const scope = {
    enforce: rawScope.enforce === undefined ? DEFAULT_POLICY.scope.enforce : assertBoolean(rawScope.enforce, 'scope.enforce'),
    requireApprovalForExpansion:
      rawScope.requireApprovalForExpansion === undefined
        ? DEFAULT_POLICY.scope.requireApprovalForExpansion
        : assertBoolean(rawScope.requireApprovalForExpansion, 'scope.requireApprovalForExpansion'),
    include: rawScope.include === undefined ? [] : assertStringArray(rawScope.include, 'scope.include', { glob: true }),
    exclude: rawScope.exclude === undefined ? [] : assertStringArray(rawScope.exclude, 'scope.exclude', { glob: true }),
  };

  const rawLimits = raw.limits ?? {};
  if (typeof rawLimits !== 'object' || Array.isArray(rawLimits)) {
    throw new Error('limits must be an object');
  }
  const limits = {
    maxChangedFiles:
      rawLimits.maxChangedFiles === undefined
        ? DEFAULT_POLICY.limits.maxChangedFiles
        : assertNonNegativeInt(rawLimits.maxChangedFiles, 'limits.maxChangedFiles'),
    maxDeletedFiles:
      rawLimits.maxDeletedFiles === undefined
        ? DEFAULT_POLICY.limits.maxDeletedFiles
        : assertNonNegativeInt(rawLimits.maxDeletedFiles, 'limits.maxDeletedFiles'),
    maxChangedLines:
      rawLimits.maxChangedLines === undefined
        ? DEFAULT_POLICY.limits.maxChangedLines
        : assertNonNegativeInt(rawLimits.maxChangedLines, 'limits.maxChangedLines'),
  };

  const protectedPaths =
    raw.protectedPaths === undefined
      ? [...DEFAULT_POLICY.protectedPaths]
      : assertStringArray(raw.protectedPaths, 'protectedPaths', { glob: true });

  const rawChecks = raw.checks ?? {};
  if (typeof rawChecks !== 'object' || Array.isArray(rawChecks)) {
    throw new Error('checks must be an object');
  }
  const checks = {
    secrets: rawChecks.secrets === undefined ? DEFAULT_POLICY.checks.secrets : assertBoolean(rawChecks.secrets, 'checks.secrets'),
    dependencyChanges:
      rawChecks.dependencyChanges === undefined
        ? DEFAULT_POLICY.checks.dependencyChanges
        : assertBoolean(rawChecks.dependencyChanges, 'checks.dependencyChanges'),
    testDeletion:
      rawChecks.testDeletion === undefined
        ? DEFAULT_POLICY.checks.testDeletion
        : assertBoolean(rawChecks.testDeletion, 'checks.testDeletion'),
    configChanges:
      rawChecks.configChanges === undefined
        ? DEFAULT_POLICY.checks.configChanges
        : assertBoolean(rawChecks.configChanges, 'checks.configChanges'),
    branchChanges:
      rawChecks.branchChanges === undefined
        ? DEFAULT_POLICY.checks.branchChanges
        : assertBoolean(rawChecks.branchChanges, 'checks.branchChanges'),
    requireTestEvidence:
      rawChecks.requireTestEvidence === undefined
        ? DEFAULT_POLICY.checks.requireTestEvidence
        : assertBoolean(rawChecks.requireTestEvidence, 'checks.requireTestEvidence'),
    testCommands:
      rawChecks.testCommands === undefined
        ? []
        : assertStringArray(rawChecks.testCommands, 'checks.testCommands'),
  };

  const rawCompletion = raw.completion ?? {};
  if (typeof rawCompletion !== 'object' || Array.isArray(rawCompletion)) {
    throw new Error('completion must be an object');
  }
  const maxStopBlocksPerFingerprint =
    rawCompletion.maxStopBlocksPerFingerprint === undefined
      ? DEFAULT_POLICY.completion.maxStopBlocksPerFingerprint
      : assertNonNegativeInt(rawCompletion.maxStopBlocksPerFingerprint, 'completion.maxStopBlocksPerFingerprint');
  const maxTotalStopBlocks =
    rawCompletion.maxTotalStopBlocks === undefined
      ? DEFAULT_POLICY.completion.maxTotalStopBlocks
      : assertNonNegativeInt(rawCompletion.maxTotalStopBlocks, 'completion.maxTotalStopBlocks');
  if (maxStopBlocksPerFingerprint < 1 || maxTotalStopBlocks < 1) {
    throw new Error('completion stop block limits must be >= 1');
  }
  if (maxTotalStopBlocks < maxStopBlocksPerFingerprint) {
    throw new Error('completion.maxTotalStopBlocks must be >= completion.maxStopBlocksPerFingerprint');
  }

  const autoRollback = raw.autoRollback === undefined ? false : assertBoolean(raw.autoRollback, 'autoRollback');
  if (autoRollback) {
    throw new Error('autoRollback must remain false; destructive automatic rollback is not supported');
  }

  const tasks = validateTasksSection(raw.tasks);
  const recovery = validateRecoverySection(raw.recovery);
  const verification = validateVerificationSection(raw.verification);
  const checkpoints = validateCheckpointsSection(raw.checkpoints);
  if (tasks.enabled && !enabled) {
    throw new Error('tasks.enabled requires the Diff Guard policy itself to be enabled');
  }
  if (recovery.enabled && !tasks.enabled) {
    throw new Error('recovery.enabled requires tasks.enabled (recovery is task-scoped)');
  }
  if (recovery.granularity.includes('operation') && !checkpoints.history) {
    throw new Error('recovery.granularity "operation" requires checkpoints.history: true');
  }
  if (!tasks.profiles[tasks.defaultProfile]) {
    throw new Error(`tasks.defaultProfile "${tasks.defaultProfile}" is not defined in tasks.profiles`);
  }

  return {
    enabled,
    mode,
    scope,
    limits,
    protectedPaths,
    checks,
    completion: {
      maxStopBlocksPerFingerprint,
      maxTotalStopBlocks,
    },
    autoRollback: false,
    tasks,
    recovery,
    verification,
    checkpoints,
  };
}

// Task Guard and Surgical Recovery configuration (opt-in, disabled by default).

export const TASK_PROFILE_DEFAULTS = Object.freeze({
  micro: { maxChangedFiles: 5, maxChangedLines: 150, maxDeletedFiles: 0, requireTestEvidence: true },
  standard: { maxChangedFiles: 20, maxChangedLines: 800, maxDeletedFiles: 3, requireTestEvidence: true },
  refactor: { maxChangedFiles: 100, maxChangedLines: 5000, maxDeletedFiles: 20, requireTestEvidence: true },
});

export const RECOVERY_GRANULARITIES = ['task', 'file', 'hunk', 'operation'];
export const UNKNOWN_MUTATION_POLICIES = ['warn', 'block'];

function section(raw, name) {
  if (raw === undefined) {
    return {};
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`${name} must be an object`);
  }
  return raw;
}

function optBool(obj, key, fallback, name) {
  return obj[key] === undefined ? fallback : assertBoolean(obj[key], `${name}.${key}`);
}

function rejectUnknownKeys(obj, allowed, name) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Error(`${name}.${key} is not a recognized setting`);
    }
  }
}

function validateTasksSection(rawInput) {
  const raw = section(rawInput, 'tasks');
  rejectUnknownKeys(
    raw,
    ['enabled', 'defaultProfile', 'requireExplicitBoundary', 'allowConcurrentTasksPerWorktree', 'unknownMutationPolicy', 'profiles'],
    'tasks',
  );
  const requireExplicitBoundary = optBool(raw, 'requireExplicitBoundary', true, 'tasks');
  if (!requireExplicitBoundary) {
    throw new Error('tasks.requireExplicitBoundary must remain true; task boundaries are not inferred automatically');
  }
  const allowConcurrent = optBool(raw, 'allowConcurrentTasksPerWorktree', false, 'tasks');
  if (allowConcurrent) {
    throw new Error('tasks.allowConcurrentTasksPerWorktree must remain false; only one writable task per worktree is supported');
  }
  const unknownMutationPolicy = raw.unknownMutationPolicy ?? 'warn';
  if (!UNKNOWN_MUTATION_POLICIES.includes(unknownMutationPolicy)) {
    throw new Error(`tasks.unknownMutationPolicy must be one of: ${UNKNOWN_MUTATION_POLICIES.join(', ')}`);
  }
  const rawProfiles = section(raw.profiles, 'tasks.profiles');
  const profiles = {};
  for (const [name, defaults] of Object.entries(TASK_PROFILE_DEFAULTS)) {
    profiles[name] = { ...defaults };
  }
  for (const [name, value] of Object.entries(rawProfiles)) {
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(name)) {
      throw new Error(`tasks.profiles name "${name}" must be lowercase alphanumeric`);
    }
    const prof = section(value, `tasks.profiles.${name}`);
    rejectUnknownKeys(prof, ['maxChangedFiles', 'maxChangedLines', 'maxDeletedFiles', 'requireTestEvidence'], `tasks.profiles.${name}`);
    const base = profiles[name] ?? { ...TASK_PROFILE_DEFAULTS.standard };
    profiles[name] = {
      maxChangedFiles:
        prof.maxChangedFiles === undefined ? base.maxChangedFiles : assertNonNegativeInt(prof.maxChangedFiles, `tasks.profiles.${name}.maxChangedFiles`),
      maxChangedLines:
        prof.maxChangedLines === undefined ? base.maxChangedLines : assertNonNegativeInt(prof.maxChangedLines, `tasks.profiles.${name}.maxChangedLines`),
      maxDeletedFiles:
        prof.maxDeletedFiles === undefined ? base.maxDeletedFiles : assertNonNegativeInt(prof.maxDeletedFiles, `tasks.profiles.${name}.maxDeletedFiles`),
      requireTestEvidence: optBool(prof, 'requireTestEvidence', base.requireTestEvidence, `tasks.profiles.${name}`),
    };
  }
  return {
    enabled: optBool(raw, 'enabled', false, 'tasks'),
    defaultProfile: raw.defaultProfile === undefined ? 'standard' : String(raw.defaultProfile),
    requireExplicitBoundary: true,
    allowConcurrentTasksPerWorktree: false,
    unknownMutationPolicy,
    profiles,
  };
}

function validateRecoverySection(rawInput) {
  const raw = section(rawInput, 'recovery');
  rejectUnknownKeys(
    raw,
    [
      'enabled',
      'granularity',
      'previewRequired',
      'requireAuthorization',
      'conflictPolicy',
      'allowAutomaticRollback',
      'preserveGitIndex',
      'requireCurrentFingerprint',
      'invalidateTestEvidence',
    ],
    'recovery',
  );
  const mustBe = (key, expected) => {
    if (raw[key] !== undefined && raw[key] !== expected) {
      throw new Error(`recovery.${key} must be ${JSON.stringify(expected)} (unsafe combinations are rejected)`);
    }
  };
  mustBe('previewRequired', true);
  mustBe('requireAuthorization', true);
  mustBe('allowAutomaticRollback', false);
  mustBe('preserveGitIndex', true);
  mustBe('requireCurrentFingerprint', true);
  mustBe('invalidateTestEvidence', true);
  mustBe('conflictPolicy', 'skip');
  const granularity =
    raw.granularity === undefined ? ['task', 'file', 'hunk'] : assertStringArray(raw.granularity, 'recovery.granularity');
  for (const g of granularity) {
    if (!RECOVERY_GRANULARITIES.includes(g)) {
      throw new Error(`recovery.granularity entries must be among: ${RECOVERY_GRANULARITIES.join(', ')}`);
    }
  }
  return {
    enabled: optBool(raw, 'enabled', false, 'recovery'),
    granularity: [...new Set(granularity)],
    previewRequired: true,
    requireAuthorization: true,
    conflictPolicy: 'skip',
    allowAutomaticRollback: false,
    preserveGitIndex: true,
    requireCurrentFingerprint: true,
    invalidateTestEvidence: true,
  };
}

function validateVerificationSection(rawInput) {
  const raw = section(rawInput, 'verification');
  rejectUnknownKeys(
    raw,
    ['requireFreshEvidence', 'distinguishNativeAndHeuristicEvidence', 'requireBuild', 'requireLint', 'requireTypeCheck', 'commands'],
    'verification',
  );
  if (raw.requireFreshEvidence === false) {
    throw new Error('verification.requireFreshEvidence must remain true');
  }
  if (raw.distinguishNativeAndHeuristicEvidence === false) {
    throw new Error('verification.distinguishNativeAndHeuristicEvidence must remain true');
  }
  const rawCommands = section(raw.commands, 'verification.commands');
  rejectUnknownKeys(rawCommands, ['test', 'build', 'lint', 'typecheck'], 'verification.commands');
  const commands = {};
  for (const key of ['test', 'build', 'lint', 'typecheck']) {
    if (rawCommands[key] !== undefined) {
      if (typeof rawCommands[key] !== 'string' || !rawCommands[key].trim()) {
        throw new Error(`verification.commands.${key} must be a non-empty string`);
      }
      commands[key] = rawCommands[key].trim();
    }
  }
  const verification = {
    requireFreshEvidence: true,
    distinguishNativeAndHeuristicEvidence: true,
    requireBuild: optBool(raw, 'requireBuild', false, 'verification'),
    requireLint: optBool(raw, 'requireLint', false, 'verification'),
    requireTypeCheck: optBool(raw, 'requireTypeCheck', false, 'verification'),
    commands,
  };
  for (const [flag, key] of [
    ['requireBuild', 'build'],
    ['requireLint', 'lint'],
    ['requireTypeCheck', 'typecheck'],
  ]) {
    if (verification[flag] && !commands[key]) {
      throw new Error(`verification.${flag} requires verification.commands.${key}`);
    }
  }
  return verification;
}

function validateCheckpointsSection(rawInput) {
  const raw = section(rawInput, 'checkpoints');
  rejectUnknownKeys(raw, ['history', 'maxFileBytes', 'maxTaskBytes', 'captureFailure'], 'checkpoints');
  const captureFailure = raw.captureFailure ?? 'warn';
  if (!['warn', 'block'].includes(captureFailure)) {
    throw new Error('checkpoints.captureFailure must be "warn" or "block"');
  }
  const maxFileBytes =
    raw.maxFileBytes === undefined ? 8 * 1024 * 1024 : assertNonNegativeInt(raw.maxFileBytes, 'checkpoints.maxFileBytes');
  const maxTaskBytes =
    raw.maxTaskBytes === undefined ? 256 * 1024 * 1024 : assertNonNegativeInt(raw.maxTaskBytes, 'checkpoints.maxTaskBytes');
  if (maxFileBytes < 1 || maxTaskBytes < maxFileBytes) {
    throw new Error('checkpoints.maxTaskBytes must be >= checkpoints.maxFileBytes >= 1');
  }
  return {
    history: optBool(raw, 'history', false, 'checkpoints'),
    maxFileBytes,
    maxTaskBytes,
    captureFailure,
  };
}

export function hashBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function loadPolicyFile(filePath) {
  const bytes = readFileSync(filePath);
  const sha256 = hashBytes(bytes);
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    throw new Error(`Invalid Diff Guard policy JSON (${error.message})`);
  }
  return { policy: validatePolicy(parsed), sha256, rawBytes: bytes };
}

export function buildDefaultPolicy({ mode = 'warn', scope = [] } = {}) {
  return validatePolicy({
    ...DEFAULT_POLICY,
    mode,
    scope: {
      ...DEFAULT_POLICY.scope,
      include: scope,
    },
  });
}

function parseSemverTuple(raw) {
  if (typeof raw !== 'string') {
    return null;
  }
  const match = raw.match(/(\d+)\.(\d+)(?:\.(\d+))?/);
  if (!match) {
    return null;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

function compareSemver(a, b) {
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) {
      return a[i] - b[i];
    }
  }
  return 0;
}

// Explicit version compatibility diagnostics for Node.js, Git, Codex CLI and Claude Code CLI.
export function checkRuntimeCompatibility({
  nodeVersion = process.version,
  gitVersion = null,
  codexVersion = null,
  claudeVersion = null,
} = {}) {
  const diagnostics = [];

  const nodeTuple = parseSemverTuple(nodeVersion);
  const nodeOk = Boolean(nodeTuple && compareSemver(nodeTuple, [20, 0, 0]) >= 0);
  if (!nodeOk) {
    diagnostics.push({
      component: 'node',
      status: 'incompatible',
      code: 'INCOMPATIBLE_NODE_VERSION',
      detected: nodeVersion ?? 'unknown',
      required: '>=20.0.0',
      message: `Node.js >= 20.0.0 is required for Diff Guard hooks (detected: ${nodeVersion ?? 'unknown'}).`,
    });
  }

  let gitStatus = 'not-checked';
  if (gitVersion !== undefined) {
    const gitTuple = parseSemverTuple(gitVersion);
    if (!gitVersion || !gitTuple) {
      gitStatus = 'unavailable';
      diagnostics.push({
        component: 'git',
        status: 'incompatible',
        code: 'GIT_UNAVAILABLE',
        detected: gitVersion ?? 'missing',
        required: '>=2.20.0',
        message: 'Git CLI was not detected; Diff Guard requires Git >= 2.20.0 for porcelain v2 diff inspection.',
      });
    } else if (compareSemver(gitTuple, [2, 20, 0]) < 0) {
      gitStatus = 'incompatible';
      diagnostics.push({
        component: 'git',
        status: 'incompatible',
        code: 'INCOMPATIBLE_GIT_VERSION',
        detected: gitVersion,
        required: '>=2.20.0',
        message: `Git >= 2.20.0 is required (detected: ${gitVersion}).`,
      });
    } else {
      gitStatus = 'compatible';
    }
  }

  let codexStatus = 'not-installed';
  if (codexVersion) {
    const codexTuple = parseSemverTuple(codexVersion);
    if (!codexTuple || compareSemver(codexTuple, [0, 167, 0]) < 0) {
      codexStatus = 'incompatible';
      diagnostics.push({
        component: 'codex',
        status: 'incompatible',
        code: 'INCOMPATIBLE_CODEX_VERSION',
        detected: codexVersion,
        required: '>=0.167.0',
        message: `Codex CLI >= 0.167.0 is required for plugin/project PreToolUse, PostToolUse and Stop hooks (detected: ${codexVersion}).`,
      });
    } else {
      codexStatus = 'compatible';
    }
  }

  let claudeStatus = 'not-installed';
  if (claudeVersion) {
    const claudeTuple = parseSemverTuple(claudeVersion);
    if (!claudeTuple || compareSemver(claudeTuple, [1, 0, 0]) < 0) {
      claudeStatus = 'incompatible';
      diagnostics.push({
        component: 'claude-code',
        status: 'incompatible',
        code: 'INCOMPATIBLE_CLAUDE_VERSION',
        detected: claudeVersion,
        required: '>=1.0.0',
        message: `Claude Code CLI >= 1.0.0 is required for plugin PreToolUse, PostToolUse and Stop hooks (detected: ${claudeVersion}).`,
      });
    } else {
      claudeStatus = 'compatible';
    }
  }

  return {
    ok: diagnostics.length === 0,
    status: diagnostics.length === 0 ? 'COMPATIBLE' : 'INCOMPATIBLE',
    runtimes: {
      node: { status: nodeOk ? 'compatible' : 'incompatible', detected: nodeVersion ?? 'unknown', required: '>=20.0.0' },
      git: { status: gitStatus, detected: gitVersion ?? null, required: '>=2.20.0' },
      codex: { status: codexStatus, detected: codexVersion ?? null, required: '>=0.167.0' },
      claudeCode: { status: claudeStatus, detected: claudeVersion ?? null, required: '>=1.0.0' },
    },
    diagnostics,
  };
}
