// Git baseline capture and session-delta inspection (zero external dependencies).
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { scan } from '../hooks/secret-scan.mjs';
import { isInternalLlmkitPath, normalizePosixPath } from './policy.mjs';
import { digestObject, withinDirectory } from './store.mjs';

const MAX_SCAN_BYTES = 2 * 1024 * 1024;

const DEPENDENCY_FILES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lock',
  'bun.lockb',
  'pyproject.toml',
  'poetry.lock',
  'uv.lock',
  'pipfile',
  'pipfile.lock',
  'cargo.toml',
  'cargo.lock',
  'go.mod',
  'go.sum',
  'gemfile',
  'gemfile.lock',
  'composer.json',
  'composer.lock',
]);

const CONFIG_PATTERNS = [
  /^(?:tsconfig|jsconfig)(?:\.[^/]+)?\.json$/i,
  /^(?:\.?eslintrc|eslint\.config|biome|prettier(?:\.config)?|\.?prettierrc)/i,
  /^(?:vite|vitest|jest|webpack|rollup|babel|next|nuxt|svelte|astro|tailwind)\.config\.[cm]?[jt]s$/i,
  /^(?:\.gitignore|\.gitattributes|\.npmrc|\.nvmrc|\.node-version|\.editorconfig)$/i,
  /^(?:dockerfile|docker-compose(?:\.[^/]+)?\.ya?ml|makefile)$/i,
  /^\.github\/workflows\/.+\.ya?ml$/i,
];

const DOC_ONLY_EXT = /\.(?:md|mdx|txt|rst|adoc|svg|png|jpe?g|gif|webp|ico)$/i;

export function isTestFilePath(relPath) {
  const norm = normalizePosixPath(relPath).toLowerCase();
  if (!norm) {
    return false;
  }
  return (
    /(?:^|\/)(?:test|tests|__tests__|spec|specs)\//.test(norm) ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(norm) ||
    /_test\.(?:go|py|rb|rs|js|ts|mjs|cjs)$/.test(norm) ||
    /(?:^|\/)test_[^/]+\.py$/.test(norm)
  );
}

export function isDependencyFile(relPath) {
  const norm = normalizePosixPath(relPath);
  const base = norm.split('/').at(-1)?.toLowerCase() ?? '';
  return DEPENDENCY_FILES.has(base) || /^requirements(?:[-_.][^/]+)?\.txt$/i.test(base);
}

export function isConfigFile(relPath) {
  const norm = normalizePosixPath(relPath);
  const base = norm.split('/').at(-1) ?? '';
  return CONFIG_PATTERNS.some((re) => re.test(norm) || re.test(base));
}

export function isCodeFile(relPath) {
  const norm = normalizePosixPath(relPath);
  if (!norm || isInternalLlmkitPath(norm)) {
    return false;
  }
  if (DOC_ONLY_EXT.test(norm)) {
    return false;
  }
  const base = norm.split('/').at(-1)?.toLowerCase() ?? '';
  if (['license', 'copying', 'changelog', 'authors', 'notice'].includes(base)) {
    return false;
  }
  return true;
}

export function runGit(projectRoot, args) {
  return spawnSync('git', ['-C', projectRoot, ...args], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    windowsHide: true,
  });
}

export function checkGitRepository(projectRoot) {
  const res = runGit(projectRoot, ['rev-parse', '--is-inside-work-tree', '--show-toplevel']);
  if (res.error) {
    return {
      isGitRepo: false,
      error: `Git CLI unavailable: ${res.error.message}`,
      topLevel: null,
    };
  }
  if (res.status !== 0) {
    return {
      isGitRepo: false,
      error: (res.stderr || 'Directory is not inside a Git work tree').trim(),
      topLevel: null,
    };
  }
  const lines = (res.stdout ?? '').trim().split(/\r?\n/);
  const inside = lines[0]?.trim() === 'true';
  const topLevel = lines[1] ? realpathSync.native(lines[1].trim()) : null;
  if (!inside || !topLevel) {
    return { isGitRepo: false, error: 'Directory is not a Git work tree', topLevel: null };
  }
  return { isGitRepo: true, error: null, topLevel };
}

export function fileHashAndMeta(projectRoot, relPath) {
  const full = join(projectRoot, ...normalizePosixPath(relPath).split('/'));
  if (!existsSync(full)) {
    return { exists: false, isSymlink: false, escapesRoot: false, size: 0, mode: null, sha256: null };
  }
  const st = lstatSync(full);
  if (st.isSymbolicLink()) {
    let escapesRoot = false;
    try {
      const target = realpathSync.native(full);
      escapesRoot = !withinDirectory(projectRoot, target);
    } catch {
      escapesRoot = true;
    }
    return {
      exists: true,
      isSymlink: true,
      escapesRoot,
      size: st.size,
      mode: st.mode & 0o777,
      sha256: null,
    };
  }
  if (!st.isFile()) {
    return { exists: true, isSymlink: false, escapesRoot: false, size: 0, mode: st.mode & 0o777, sha256: null };
  }
  const bytes = readFileSync(full);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return {
    exists: true,
    isSymlink: false,
    escapesRoot: false,
    size: bytes.length,
    mode: st.mode & 0o777,
    sha256,
  };
}

export function parseIndexStage(projectRoot) {
  const res = runGit(projectRoot, ['ls-files', '--stage', '-z']);
  const entries = {};
  if (res.status !== 0 || !res.stdout) {
    return entries;
  }
  for (const record of res.stdout.split('\0')) {
    if (!record) {
      continue;
    }
    const tab = record.indexOf('\t');
    if (tab < 0) {
      continue;
    }
    const meta = record.slice(0, tab).split(' ');
    const path = normalizePosixPath(record.slice(tab + 1));
    if (!path || isInternalLlmkitPath(path)) {
      continue;
    }
    // Keep stage 0 (or highest available during merge conflict).
    entries[path] = { mode: meta[0], blobSha: meta[1], stage: Number(meta[2] ?? 0) };
  }
  return entries;
}

export function parsePorcelainStatus(projectRoot) {
  const res = runGit(projectRoot, ['status', '--porcelain=v1', '-z', '-uall']);
  const items = new Map();
  const renames = [];
  if (res.status !== 0 || !res.stdout) {
    return { items, renames };
  }
  const tokens = res.stdout.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i];
    if (!token || token.length < 4) {
      continue;
    }
    const x = token[0];
    const y = token[1];
    const path = normalizePosixPath(token.slice(3));
    let origPath = null;
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      origPath = normalizePosixPath(tokens[++i] ?? '');
    }
    if (!path || isInternalLlmkitPath(path)) {
      continue;
    }
    items.set(path, { x, y, code: `${x}${y}`, origPath });
    if (origPath && !isInternalLlmkitPath(origPath)) {
      renames.push({ from: origPath, to: path, code: `${x}${y}` });
    }
  }
  return { items, renames };
}

export function currentHeadAndBranch(projectRoot) {
  const headRes = runGit(projectRoot, ['rev-parse', '--verify', 'HEAD']);
  const head = headRes.status === 0 ? headRes.stdout.trim() : null;
  const branchRes = runGit(projectRoot, ['symbolic-ref', '--short', 'HEAD']);
  const branch = branchRes.status === 0 ? branchRes.stdout.trim() : head ? `DETACHED@${head.slice(0, 12)}` : 'UNBORN';
  return { head, branch };
}

export function captureBaseline(projectRoot) {
  const repo = checkGitRepository(projectRoot);
  if (!repo.isGitRepo) {
    return { isGitRepo: false, error: repo.error };
  }
  const { head, branch } = currentHeadAndBranch(projectRoot);
  const index = parseIndexStage(projectRoot);
  const { items: statusItems, renames } = parsePorcelainStatus(projectRoot);
  const dirtyWorktree = {};
  const untracked = {};

  for (const [path, st] of statusItems.entries()) {
    const meta = fileHashAndMeta(projectRoot, path);
    const record = { code: st.code, origPath: st.origPath, ...meta };
    if (st.code === '??') {
      untracked[path] = record;
    } else {
      dirtyWorktree[path] = record;
    }
  }

  // Record executable bit snapshot for tracked files on POSIX so chmod changes are also caught.
  const trackedModes = {};
  for (const [path, info] of Object.entries(index)) {
    trackedModes[path] = info.mode;
  }

  const baseline = {
    isGitRepo: true,
    capturedAt: new Date().toISOString(),
    topLevel: repo.topLevel,
    head,
    branch,
    index,
    trackedModes,
    dirtyWorktree,
    untracked,
    renames,
  };
  return {
    ...baseline,
    baselineDigest: digestObject({
      head: baseline.head,
      branch: baseline.branch,
      index: baseline.index,
      dirtyWorktree: baseline.dirtyWorktree,
      untracked: baseline.untracked,
    }),
  };
}

function diffLinesForPath(projectRoot, relPath, { staged = false, baseRef = null } = {}) {
  // --no-ext-diff/--no-textconv: repository-controlled diff drivers must never execute during inspection.
  const safe = ['diff', '--no-ext-diff', '--no-textconv', '--unified=0', '--no-color'];
  const args = baseRef
    ? [...safe, baseRef, '--', relPath]
    : staged
      ? [...safe, '--cached', '--', relPath]
      : [...safe, '--', relPath];
  const res = runGit(projectRoot, args);
  if (res.status !== 0 || !res.stdout) {
    return { added: [], removed: [] };
  }
  const added = [];
  const removed = [];
  for (const line of res.stdout.split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@')) {
      continue;
    }
    if (line.startsWith('+')) {
      added.push(line.slice(1));
    } else if (line.startsWith('-')) {
      removed.push(line.slice(1));
    }
  }
  return { added, removed };
}

const TEST_WEAKEN_PATTERNS = [
  { id: 'test-skip', re: /\b(?:test|it|describe|suite)\.(?:skip|only|todo)\s*\(/ },
  { id: 'x-skip', re: /\b(?:xit|xdescribe|xtest)\s*\(/ },
  { id: 'python-skip', re: /@(?:unittest|pytest\.mark)\.skip(?:If|Unless)?\b/ },
  { id: 'go-rust-skip', re: /\bt\.Skip(?:f|Now)?\s*\(|#\[ignore\b/ },
];

const TEST_CASE_RE = /\b(?:test|it)\s*\(|^\s*def\s+test_\w+\s*\(|^\s*func\s+Test\w+\s*\(/;
const ASSERTION_RE = /\b(?:assert(?:\.\w+)?|expect)\s*\(/;

export function inspectTestWeakening(relPath, addedLines, removedLines) {
  if (!isTestFilePath(relPath)) {
    return [];
  }
  const findings = [];
  for (const line of addedLines) {
    for (const pat of TEST_WEAKEN_PATTERNS) {
      if (pat.re.test(line)) {
        findings.push({ kind: pat.id, detail: `Added ${pat.id} marker in ${relPath}` });
        break;
      }
    }
  }
  const removedCases = removedLines.filter((l) => TEST_CASE_RE.test(l)).length;
  const addedCases = addedLines.filter((l) => TEST_CASE_RE.test(l)).length;
  if (removedCases > addedCases) {
    findings.push({
      kind: 'removed-tests',
      detail: `Removed ${removedCases - addedCases} test case(s) in ${relPath}`,
    });
  }
  const removedAsserts = removedLines.filter((l) => ASSERTION_RE.test(l)).length;
  const addedAsserts = addedLines.filter((l) => ASSERTION_RE.test(l)).length;
  if (removedAsserts >= 2 && addedAsserts === 0) {
    findings.push({
      kind: 'removed-assertions',
      detail: `Removed ${removedAsserts} assertion(s) without replacement in ${relPath}`,
    });
  }
  return findings;
}

export function inspectSessionChanges(projectRoot, baseline) {
  const repo = checkGitRepository(projectRoot);
  if (!repo.isGitRepo) {
    return {
      isGitRepo: false,
      error: repo.error,
      diffFingerprint: null,
      changes: [],
      baselinePreserved: [],
      branchChanged: false,
      headChanged: false,
      summary: { totalFiles: 0, deletedFiles: 0, changedLines: 0, hasCodeChanges: false },
      secretFindings: [],
      testWeakening: [],
      symlinkEscapes: [],
    };
  }

  const { head: currentHead, branch: currentBranch } = currentHeadAndBranch(projectRoot);
  const currentIndex = parseIndexStage(projectRoot);
  const { items: currentStatus, renames } = parsePorcelainStatus(projectRoot);

  const baseIndex = baseline?.index ?? {};
  const baseDirty = baseline?.dirtyWorktree ?? {};
  const baseUntracked = baseline?.untracked ?? {};

  const branchChanged = Boolean(baseline?.branch && currentBranch !== baseline.branch);
  const headChanged = Boolean(baseline?.head && currentHead !== baseline.head);

  const candidatePaths = new Set([
    ...Object.keys(baseIndex),
    ...Object.keys(currentIndex),
    ...Object.keys(baseDirty),
    ...Object.keys(baseUntracked),
    ...currentStatus.keys(),
  ]);

  const renameTargetMap = new Map(renames.map((r) => [r.to, r.from]));
  const renameSourceSet = new Set(renames.map((r) => r.from));

  const changes = [];
  const baselinePreserved = [];
  const secretFindings = [];
  const testWeakening = [];
  const symlinkEscapes = [];
  let totalChangedLines = 0;

  for (const relPath of [...candidatePaths].sort()) {
    if (isInternalLlmkitPath(relPath)) {
      continue;
    }

    const baseIdx = baseIndex[relPath] ?? null;
    const curIdx = currentIndex[relPath] ?? null;
    const baseDirtyRec = baseDirty[relPath] ?? null;
    const baseUntrackedRec = baseUntracked[relPath] ?? null;
    const curStatus = currentStatus.get(relPath) ?? null;

    const wasDirtyBefore = Boolean(baseDirtyRec || baseUntrackedRec);
    const inAnyDelta =
      Boolean(curStatus) ||
      wasDirtyBefore ||
      Boolean(baseIdx && !curIdx) ||
      Boolean(!baseIdx && curIdx) ||
      Boolean(baseIdx && curIdx && (baseIdx.blobSha !== curIdx.blobSha || baseIdx.mode !== curIdx.mode));

    if (!inAnyDelta) {
      continue;
    }

    const curMeta = fileHashAndMeta(projectRoot, relPath);
    if (curMeta.isSymlink && curMeta.escapesRoot) {
      symlinkEscapes.push({ path: relPath, reason: 'Symbolic link target escapes project root' });
    }

    const indexChanged =
      Boolean(baseIdx?.blobSha !== curIdx?.blobSha) || Boolean(baseIdx?.mode !== curIdx?.mode);
    const permissionChanged =
      Boolean(baseIdx && curIdx && baseIdx.mode !== curIdx.mode) ||
      Boolean(
        process.platform !== 'win32' &&
          (baseDirtyRec || baseUntrackedRec) &&
          curMeta.exists &&
          (baseDirtyRec?.mode ?? baseUntrackedRec?.mode) !== curMeta.mode,
      );

    // Check if this file was already dirty/untracked at baseline and remained completely unchanged.
    if (wasDirtyBefore && !indexChanged && !permissionChanged) {
      const prior = baseDirtyRec ?? baseUntrackedRec;
      const sameContent =
        prior.exists === curMeta.exists &&
        prior.sha256 === curMeta.sha256 &&
        prior.isSymlink === curMeta.isSymlink;
      if (sameContent) {
        baselinePreserved.push({
          path: relPath,
          origin: baseUntrackedRec ? 'pre-existing-untracked' : 'pre-existing-dirty',
          sha256: curMeta.sha256,
        });
        continue;
      }
    }

    // If a file was not dirty before, not staged differently, and currently has no git status, skip.
    if (!wasDirtyBefore && !curStatus && !indexChanged && !permissionChanged) {
      continue;
    }

    // Classify the session change kind.
    let kind = 'modified';
    if (renameTargetMap.has(relPath)) {
      kind = 'renamed';
    } else if (!curMeta.exists || curStatus?.y === 'D' || curStatus?.x === 'D') {
      kind = 'deleted';
    } else if (!baseIdx && !baseUntrackedRec) {
      kind = 'added';
    } else if (permissionChanged && !indexChanged && (!curStatus || curStatus.code === ' M')) {
      kind = 'permission-changed';
    }

    // Collect added/removed lines for line counting, secret scanning, and test weakening.
    // Compare directly against baseline.head (or HEAD) when available so mid-session commits
    // cannot hide added secrets, weakened tests or line deltas, and staged+unstaged edits are not double-counted.
    const diffBaseRef = baseline?.head ?? currentHead ?? null;
    let addedLines = [];
    let removedLines = [];
    if (kind === 'added' && curMeta.exists && !curMeta.isSymlink && curMeta.size <= MAX_SCAN_BYTES) {
      const text = readFileSync(join(projectRoot, ...relPath.split('/')), 'utf8');
      addedLines = text.split(/\r?\n/);
    } else if (kind !== 'deleted' && curMeta.exists && !curMeta.isSymlink) {
      if (diffBaseRef) {
        const netDiff = diffLinesForPath(projectRoot, relPath, { baseRef: diffBaseRef });
        addedLines = netDiff.added;
        removedLines = netDiff.removed;
      } else {
        const unstagedDiff = diffLinesForPath(projectRoot, relPath, { staged: false });
        const stagedDiff = diffLinesForPath(projectRoot, relPath, { staged: true });
        addedLines = [...stagedDiff.added, ...unstagedDiff.added];
        removedLines = [...stagedDiff.removed, ...unstagedDiff.removed];
      }
      // If a pre-existing untracked file was further modified during the session, scan its current content.
      if (addedLines.length === 0 && baseUntrackedRec && curMeta.size <= MAX_SCAN_BYTES) {
        addedLines = readFileSync(join(projectRoot, ...relPath.split('/')), 'utf8').split(/\r?\n/);
      }
    } else if (kind === 'deleted') {
      if (diffBaseRef) {
        removedLines = diffLinesForPath(projectRoot, relPath, { baseRef: diffBaseRef }).removed;
      } else {
        const stagedDiff = diffLinesForPath(projectRoot, relPath, { staged: true });
        const unstagedDiff = diffLinesForPath(projectRoot, relPath, { staged: false });
        removedLines = [...stagedDiff.removed, ...unstagedDiff.removed];
      }
    }

    const lineDelta = addedLines.length + removedLines.length;
    totalChangedLines += lineDelta;

    // Secret scan on added lines only (never echoes matched secret values).
    if (addedLines.length > 0) {
      const hits = scan(addedLines.join('\n'));
      if (hits.length > 0) {
        secretFindings.push({ path: relPath, patterns: hits });
      }
    }

    // Test weakening checks on modified test files.
    const weaken = inspectTestWeakening(relPath, addedLines, removedLines);
    for (const item of weaken) {
      testWeakening.push({ path: relPath, ...item });
    }

    // Skip duplicate delete entry if paired in an explicit Git rename.
    if (kind === 'deleted' && renameSourceSet.has(relPath)) {
      continue;
    }

    changes.push({
      path: relPath,
      fromPath: renameTargetMap.get(relPath) ?? null,
      kind,
      staged: Boolean(indexChanged || (curStatus && curStatus.x !== ' ' && curStatus.x !== '?')),
      unstaged: Boolean(curStatus && (curStatus.y !== ' ' || curStatus.code === '??')),
      wasDirtyBefore,
      permissionChanged,
      isSymlink: curMeta.isSymlink,
      sha256: curMeta.sha256,
      indexBlob: curIdx?.blobSha ?? null,
      indexMode: curIdx?.mode ?? null,
      addedLines: addedLines.length,
      removedLines: removedLines.length,
      isTestFile: isTestFilePath(relPath),
      isDependencyFile: isDependencyFile(relPath),
      isConfigFile: isConfigFile(relPath),
      isCodeFile: isCodeFile(relPath),
    });
  }

  const deletedFiles = changes.filter((c) => c.kind === 'deleted').length;
  const hasCodeChanges = changes.some((c) => c.isCodeFile);
  const diffFingerprint = digestObject({
    head: currentHead,
    branch: currentBranch,
    changes: changes.map((c) => ({
      path: c.path,
      kind: c.kind,
      sha256: c.sha256,
      indexBlob: c.indexBlob,
      indexMode: c.indexMode,
      permissionChanged: c.permissionChanged,
    })),
    symlinkEscapes,
  });

  return {
    isGitRepo: true,
    error: null,
    head: currentHead,
    branch: currentBranch,
    branchChanged,
    headChanged,
    diffFingerprint,
    changes,
    baselinePreserved,
    summary: {
      totalFiles: changes.length,
      deletedFiles,
      changedLines: totalChangedLines,
      hasCodeChanges,
    },
    secretFindings,
    testWeakening,
    symlinkEscapes,
  };
}

// Parse `git status --porcelain=v2 --branch -z -uall` in a single Git spawn.
function parsePorcelainV2(projectRoot) {
  const res = runGit(projectRoot, ['status', '--porcelain=v2', '--branch', '-z', '-uall']);
  let head = null;
  let branch = 'UNBORN';
  const items = new Map();
  const staged = new Set();
  const renames = [];
  if (res.status !== 0 || !res.stdout) {
    const fallback = currentHeadAndBranch(projectRoot);
    return { head: fallback.head, branch: fallback.branch, items, staged, renames };
  }
  const splitAfterFields = (line, count) => {
    let pos = 0;
    for (let k = 0; k < count; k++) {
      pos = line.indexOf(' ', pos);
      if (pos < 0) {
        return '';
      }
      pos++;
    }
    return line.slice(pos);
  };
  const tokens = res.stdout.split('\0');
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (!tok) {
      continue;
    }
    if (tok.startsWith('# branch.oid ')) {
      const oid = tok.slice('# branch.oid '.length).trim();
      head = oid === '(initial)' ? null : oid;
    } else if (tok.startsWith('# branch.head ')) {
      const name = tok.slice('# branch.head '.length).trim();
      branch = name === '(detached)' ? (head ? `DETACHED@${head.slice(0, 12)}` : 'UNBORN') : name;
    } else if (tok.startsWith('1 ')) {
      const xy = tok.slice(2, 4);
      const rel = normalizePosixPath(splitAfterFields(tok, 8));
      if (rel && !isInternalLlmkitPath(rel)) {
        items.set(rel, { xy, origPath: null });
        if (xy[0] !== '.') {
          staged.add(rel);
        }
      }
    } else if (tok.startsWith('2 ')) {
      const xy = tok.slice(2, 4);
      const rel = normalizePosixPath(splitAfterFields(tok, 9));
      const orig = normalizePosixPath(tokens[++i] ?? '');
      if (rel && !isInternalLlmkitPath(rel)) {
        items.set(rel, { xy, origPath: orig || null });
        if (xy[0] !== '.') {
          staged.add(rel);
        }
        if (orig && !isInternalLlmkitPath(orig)) {
          renames.push({ from: orig, to: rel, code: xy });
        }
      }
    } else if (tok.startsWith('u ')) {
      const xy = tok.slice(2, 4);
      const rel = normalizePosixPath(splitAfterFields(tok, 10));
      if (rel && !isInternalLlmkitPath(rel)) {
        items.set(rel, { xy, origPath: null });
        staged.add(rel);
      }
    } else if (tok.startsWith('? ')) {
      const rel = normalizePosixPath(tok.slice(2));
      if (rel && !isInternalLlmkitPath(rel)) {
        items.set(rel, { xy: '??', origPath: null });
      }
    }
  }
  return { head, branch, items, staged, renames };
}

// Fast O(1)-git-spawn discovery of paths changed relative to a task baseline (no per-file `git diff`).
export function listChangedPathsSinceBaseline(projectRoot, baseline) {
  const { head, branch, items: currentStatus, staged, renames } = parsePorcelainV2(projectRoot);
  const currentIndex = parseIndexStage(projectRoot);
  const baseIndex = baseline?.index ?? {};
  const baseDirty = baseline?.dirtyWorktree ?? {};
  const baseUntracked = baseline?.untracked ?? {};

  const candidates = new Set([
    ...Object.keys(baseDirty),
    ...Object.keys(baseUntracked),
    ...currentStatus.keys(),
  ]);
  for (const rel of Object.keys(baseIndex)) {
    const cur = currentIndex[rel];
    const base = baseIndex[rel];
    if (!cur || cur.blobSha !== base.blobSha || cur.mode !== base.mode) {
      candidates.add(rel);
    }
  }
  for (const rel of Object.keys(currentIndex)) {
    if (!baseIndex[rel]) {
      candidates.add(rel);
    }
  }
  if (baseline?.head && head && head !== baseline.head) {
    const diffRes = runGit(projectRoot, ['diff', '--name-only', '-z', '--no-ext-diff', '--no-textconv', baseline.head, head]);
    if (diffRes.status === 0 && diffRes.stdout) {
      for (const rel of diffRes.stdout.split('\0').filter(Boolean)) {
        candidates.add(normalizePosixPath(rel));
      }
    }
  }

  const changedPaths = [];
  for (const rel of [...candidates].sort()) {
    if (!rel || isInternalLlmkitPath(rel)) {
      continue;
    }
    const baseIdx = baseIndex[rel] ?? null;
    const curIdx = currentIndex[rel] ?? null;
    const basePrior = baseDirty[rel] ?? baseUntracked[rel] ?? null;
    const indexChanged = (baseIdx?.blobSha ?? null) !== (curIdx?.blobSha ?? null) || (baseIdx?.mode ?? null) !== (curIdx?.mode ?? null);
    if (basePrior && !indexChanged) {
      const curMeta = fileHashAndMeta(projectRoot, rel);
      const modeSame = process.platform === 'win32' || !curMeta.exists || basePrior.mode === curMeta.mode;
      if (modeSame && basePrior.exists === curMeta.exists && basePrior.sha256 === curMeta.sha256 && basePrior.isSymlink === curMeta.isSymlink) {
        continue;
      }
    }
    changedPaths.push(rel);
  }
  for (const r of renames) {
    if (r.from && !isInternalLlmkitPath(r.from) && !changedPaths.includes(r.from)) {
      changedPaths.push(r.from);
    }
  }
  return { head, branch, index: currentIndex, staged, changedPaths: changedPaths.sort(), renames };
}
