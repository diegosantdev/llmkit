// Concurrency-safe, tamper-evident Diff Guard state storage with path/symlink defense.
import { createHash, createHmac, randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path';
import { isInternalLlmkitPath, normalizePosixPath } from './policy.mjs';

export const POLICY_FILE = 'diff-guard.json';
export const SESSION_FILE = 'diff-session.json';
export const APPROVALS_FILE = 'diff-approvals.json';
export const EVIDENCE_FILE = 'test-evidence.json';
export const LOCK_FILE = 'diff-guard.lock';

const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 30000;
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepMs(ms) {
  Atomics.wait(SLEEP_BUF, 0, 0, ms);
}

export function canonicalJson(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalJson);
  }
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .map((key) => [key, canonicalJson(value[key])]),
    );
  }
  return value;
}

export function digestObject(value) {
  return 'sha256:' + createHash('sha256').update(JSON.stringify(canonicalJson(value))).digest('hex');
}

export function hmacObject(value, secret) {
  return 'hmac-sha256:' + createHmac('sha256', secret).update(JSON.stringify(canonicalJson(value))).digest('hex');
}

export function withinDirectory(root, target) {
  const part = relative(root, target);
  return part === '' || (!isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`));
}

// Walk every path segment so symlinks and Windows junctions cannot redirect paths.
export function assertNoLinkSegments(baseDir, relPath = '') {
  const root = realpathSync.native(resolve(baseDir));
  const rootStat = lstatSync(root);
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new Error(`Expected regular directory without links: ${baseDir}`);
  }
  if (!relPath) {
    return root;
  }
  const normalized = normalizePosixPath(relPath);
  if (
    !normalized ||
    normalized.startsWith('/') ||
    /^[a-z]:/i.test(normalized) ||
    normalized.includes('\0')
  ) {
    throw new Error(`Unsafe relative path: ${relPath}`);
  }
  const parts = normalized.split('/');
  if (parts.some((p) => !p || p === '.' || p === '..')) {
    throw new Error(`Path traversal refused: ${relPath}`);
  }
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    try {
      const stat = lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new Error(`Symbolic link or junction refused: ${current}`);
      }
    } catch (error) {
      if (error.code === 'ENOENT') {
        break;
      }
      throw error;
    }
  }
  const resolved = resolve(root, ...parts);
  if (!withinDirectory(root, resolved)) {
    throw new Error(`Path escapes project root: ${relPath}`);
  }
  return resolved;
}

export function safeProjectRoot(inputPath) {
  const resolved = resolve(inputPath);
  const rootPrefix = parse(resolved).root;
  let current = rootPrefix;
  for (const part of relative(rootPrefix, resolved).split(sep).filter(Boolean)) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new Error(`Project path must not traverse symbolic links or junctions: ${current}`);
    }
  }
  const canonical = realpathSync.native(resolved);
  if (canonical === dirname(canonical) || canonical === realpathSync.native(homedir())) {
    throw new Error('Project must be a regular workspace directory, not filesystem root or home directory');
  }
  return canonical;
}

export function resolveSafeProjectPath(projectDir, candidatePath) {
  if (typeof candidatePath !== 'string' || !candidatePath.trim()) {
    return { valid: false, reason: 'empty path', relPath: '' };
  }
  const trimmed = candidatePath.trim();
  if (trimmed.includes('\0')) {
    return { valid: false, reason: 'null byte in path', relPath: '' };
  }
  const root = safeProjectRoot(projectDir);
  let target;
  if (isAbsolute(trimmed)) {
    target = resolve(trimmed);
  } else {
    target = resolve(root, trimmed);
  }
  if (!withinDirectory(root, target)) {
    return { valid: false, reason: 'path escapes project root', relPath: normalizePosixPath(trimmed) };
  }
  const rel = normalizePosixPath(relative(root, target));
  if (!rel) {
    return { valid: true, relPath: '.', absPath: root, internal: false };
  }
  try {
    const absPath = assertNoLinkSegments(root, rel);
    return { valid: true, relPath: rel, absPath, internal: isInternalLlmkitPath(rel) };
  } catch (error) {
    return { valid: false, reason: error.message, relPath: rel };
  }
}

export function stateDirectory(projectRoot, externalStateDir = null) {
  if (externalStateDir) {
    const ext = resolve(externalStateDir);
    if (withinDirectory(projectRoot, ext)) {
      throw new Error('External state directory must live outside the project root');
    }
    mkdirSync(ext, { recursive: true });
    return assertNoLinkSegments(ext);
  }
  const dir = assertNoLinkSegments(projectRoot, '.llmkit');
  mkdirSync(dir, { recursive: true });
  return assertNoLinkSegments(projectRoot, '.llmkit');
}

export function policyPath(projectRoot) {
  return assertNoLinkSegments(projectRoot, `.llmkit/${POLICY_FILE}`);
}

export function stateFilePath(projectRoot, name, externalStateDir = null) {
  const dir = stateDirectory(projectRoot, externalStateDir);
  return assertNoLinkSegments(dir, name);
}

export function withLock(projectRoot, fn, { externalStateDir = null, timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const lockFile = stateFilePath(projectRoot, LOCK_FILE, externalStateDir);
  const started = Date.now();
  let acquired = false;

  while (!acquired) {
    try {
      const fd = openSync(lockFile, 'wx');
      try {
        writeFileSync(fd, JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n', 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      if (error.code !== 'EEXIST') {
        throw error;
      }
      // Recover genuinely stale locks left behind by abruptly terminated processes.
      try {
        const stat = lstatSync(lockFile);
        if (stat.isSymbolicLink()) {
          throw new Error(`Refusing symbolic link lockfile: ${lockFile}`);
        }
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          try {
            unlinkSync(lockFile);
          } catch {
            // Another worker already cleaned or replaced it.
          }
          continue;
        }
      } catch (statErr) {
        if (statErr.code === 'ENOENT') {
          continue;
        }
        throw statErr;
      }
      if (Date.now() - started >= timeoutMs) {
        throw new Error(`Timed out waiting for Diff Guard lock: ${lockFile}`);
      }
      sleepMs(25 + Math.floor(Math.random() * 25));
    }
  }

  try {
    return fn();
  } finally {
    try {
      unlinkSync(lockFile);
    } catch {
      // Best-effort cleanup; stale lock recovery covers abrupt termination.
    }
  }
}

export function atomicWriteJson(targetPath, data) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  // Refuse replacing a symbolic link.
  try {
    if (lstatSync(targetPath).isSymbolicLink()) {
      throw new Error(`Refusing to overwrite symbolic link: ${targetPath}`);
    }
  } catch (error) {
    if (error.code !== 'ENOENT') {
      throw error;
    }
  }

  const tmpName = `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  const tmpPath = join(dir, tmpName);
  const payload = JSON.stringify(data, null, 2) + '\n';
  const fd = openSync(tmpPath, 'wx');
  try {
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
  } catch (error) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw error;
  }
  closeSync(fd);

  // On Windows, renameSync over an existing file can transiently hit EPERM/EACCES under concurrency.
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(tmpPath, targetPath);
      return;
    } catch (error) {
      if ((error.code === 'EPERM' || error.code === 'EACCES' || error.code === 'EBUSY') && attempt < 4) {
        sleepMs(15 * (attempt + 1));
        continue;
      }
      try {
        unlinkSync(tmpPath);
      } catch {
        // ignore
      }
      throw error;
    }
  }
}

export function cleanupOrphanTemps(dir) {
  if (!existsSync(dir)) {
    return;
  }
  const now = Date.now();
  for (const name of readdirSync(dir)) {
    if (!name.startsWith('.tmp.')) {
      continue;
    }
    const full = join(dir, name);
    try {
      const st = lstatSync(full);
      if (st.isFile() && now - st.mtimeMs > LOCK_STALE_MS) {
        unlinkSync(full);
      }
    } catch {
      // ignore
    }
  }
}

export function sealEnvelope(kind, payload, { secret = null } = {}) {
  const body = { version: 1, kind, payload };
  const integrity = {
    digest: digestObject(body),
    ...(secret ? { hmac: hmacObject(body, secret) } : {}),
  };
  return { ...body, integrity };
}

export function verifyEnvelope(filePath, expectedKind, { secret = null } = {}) {
  if (!existsSync(filePath)) {
    return { exists: false, valid: true, payload: null, error: null };
  }
  const stat = lstatSync(filePath);
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return { exists: true, valid: false, payload: null, error: `Non-regular or linked state file: ${filePath}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch (error) {
    return { exists: true, valid: false, payload: null, error: `Corrupted JSON in ${filePath}: ${error.message}` };
  }
  if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || parsed.kind !== expectedKind || !parsed.payload) {
    return { exists: true, valid: false, payload: null, error: `Invalid state envelope shape in ${filePath}` };
  }
  const body = { version: parsed.version, kind: parsed.kind, payload: parsed.payload };
  const expectedDigest = digestObject(body);
  if (parsed.integrity?.digest !== expectedDigest) {
    return {
      exists: true,
      valid: false,
      payload: null,
      error: `Integrity digest mismatch in ${expectedKind} state (possible tampering or partial modification)`,
    };
  }
  if (secret) {
    const expectedHmac = hmacObject(body, secret);
    if (parsed.integrity?.hmac !== expectedHmac) {
      return {
        exists: true,
        valid: false,
        payload: null,
        error: `HMAC signature mismatch in ${expectedKind} state (unauthenticated modification)`,
      };
    }
  }
  return { exists: true, valid: true, payload: parsed.payload, digest: expectedDigest, error: null };
}
