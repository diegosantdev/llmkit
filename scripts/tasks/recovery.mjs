// Surgical Recovery: task/file/hunk/operation recovery plans, Conflict Guard, authorized
// transactions with per-file journal, recovery-of-recovery and evidence invalidation.
import { randomBytes } from 'node:crypto';
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isInternalLlmkitPath, normalizePosixPath } from '../diff-guard/policy.mjs';
import { assertNoLinkSegments, resolveSafeProjectPath, safeProjectRoot, withinDirectory } from '../diff-guard/store.mjs';
import { currentHeadAndBranch, parseIndexStage, runGit } from '../diff-guard/git-inspect.mjs';
import { applyReverseHunks, buildTextDelta, dependencyWarnings, joinLines, locateHunk, splitLines } from './textdiff.mjs';
import {
  TaskError,
  containsSecret,
  currentFingerprintFor,
  isSensitivePath,
  loadTaskDelta,
  loadTaskGuard,
  recomputeRecoveryState,
  refuseInsideAgent,
} from './engine.mjs';
import {
  IntegrityError,
  appendJournalEvent,
  appendLedger,
  clearJournalEvents,
  confirmationToken,
  getObject,
  loadIndex,
  loadJournal,
  loadLedger,
  loadPlan,
  loadTask,
  nextId,
  putObject,
  saveIndex,
  saveJournal,
  savePlan,
  saveTask,
  sha256Hex,
  withTaskLock,
} from './store.mjs';

export const CONFLICT_CODES = [
  'CONFLICT_CONTENT_CHANGED',
  'CONFLICT_OVERLAPPING_HUNKS',
  'CONFLICT_AMBIGUOUS_CONTEXT',
  'CONFLICT_FILE_REPLACED',
  'CONFLICT_RENAME_COLLISION',
  'CONFLICT_BRANCH_CHANGED',
  'CONFLICT_INDEX_CHANGED',
  'CONFLICT_EXTERNAL_MODIFICATION',
  'CONFLICT_MISSING_BASELINE',
  'CONFLICT_CORRUPTED_CHECKPOINT',
  'CONFLICT_UNSAFE_PATH',
  'CONFLICT_ENCODING_UNSUPPORTED',
  'CONFLICT_DEPENDENT_OPERATION',
];

const CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';
const RESERVED_WIN = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function guardFor(root, opts) {
  const guard = loadTaskGuard(root, opts);
  if (!guard.enabled) {
    throw new TaskError('UNSUPPORTED', `Task Guard is not active: ${guard.error ?? guard.reason}`);
  }
  if (!guard.policy.recovery.enabled) {
    throw new TaskError('UNSUPPORTED', 'Surgical Recovery is disabled; set "recovery": { "enabled": true } in .llmkit/diff-guard.json.');
  }
  return guard;
}

function readState(root, rel) {
  const abs = join(root, ...rel.split('/'));
  let st;
  try {
    st = lstatSync(abs);
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') {
      return { abs, exists: false, sha256: null, bytes: null };
    }
    return { abs, exists: true, unsafe: `cannot stat (${error.code})` };
  }
  if (st.isSymbolicLink()) {
    return { abs, exists: true, unsafe: 'symbolic link or junction' };
  }
  if (!st.isFile()) {
    return { abs, exists: true, unsafe: 'not a regular file', replaced: true };
  }
  if (st.nlink > 1) {
    return { abs, exists: true, unsafe: 'hard-linked file' };
  }
  const bytes = readFileSync(abs);
  return { abs, exists: true, bytes, sha256: sha256Hex(bytes), mode: st.mode & 0o777, dev: st.dev, ino: st.ino };
}

function makePathChecker(projectDir) {
  const root = safeProjectRoot(projectDir);
  const dirCache = new Map();
  const dirEntries = (parentAbs) => {
    if (!dirCache.has(parentAbs)) {
      try {
        dirCache.set(parentAbs, readdirSync(parentAbs));
      } catch {
        dirCache.set(parentAbs, null);
      }
    }
    return dirCache.get(parentAbs);
  };
  return (rel) => {
    if (typeof rel !== 'string' || !rel.trim() || rel.includes('\0')) {
      return { code: 'CONFLICT_UNSAFE_PATH', detail: 'empty or null-bearing path' };
    }
    const norm = normalizePosixPath(rel);
    if (!norm || norm.startsWith('/') || /^[a-z]:/i.test(norm) || isAbsolute(rel)) {
      return { code: 'CONFLICT_UNSAFE_PATH', detail: 'path must be canonical project-relative' };
    }
    const parts = norm.split('/');
    for (const part of parts) {
      if (!part || part === '.' || part === '..' || /[<>:"|?*\x00-\x1f\x7f]/.test(part) || /[. ]$/.test(part) || RESERVED_WIN.test(part)) {
        return { code: 'CONFLICT_UNSAFE_PATH', detail: `non-portable or reserved path segment "${part}"` };
      }
    }
    const target = resolve(root, ...parts);
    if (!withinDirectory(root, target)) {
      return { code: 'CONFLICT_UNSAFE_PATH', detail: 'path escapes project root' };
    }
    const relFromRoot = normalizePosixPath(relative(root, target));
    if (relFromRoot !== norm || isInternalLlmkitPath(relFromRoot)) {
      return { code: 'CONFLICT_UNSAFE_PATH', detail: 'path is internal or not canonical' };
    }
    // Walk every in-project segment so symlinks and Windows junctions cannot redirect targets.
    let current = root;
    for (const part of parts) {
      current = join(current, part);
      try {
        if (lstatSync(current).isSymbolicLink()) {
          return { code: 'CONFLICT_UNSAFE_PATH', detail: `symbolic link or junction refused: ${current}` };
        }
      } catch (error) {
        if (error.code === 'ENOENT') {
          break;
        }
        return { code: 'CONFLICT_UNSAFE_PATH', detail: error.message };
      }
    }
    if (CASE_INSENSITIVE_FS || norm !== norm.normalize('NFC')) {
      const parentAbs = join(root, ...parts.slice(0, -1));
      const leaf = basename(norm);
      const list = dirEntries(parentAbs);
      if (list) {
        const fold = (s) => s.normalize('NFC').toLowerCase();
        const clash = list.find((name) => name !== leaf && (CASE_INSENSITIVE_FS ? fold(name) === fold(leaf) : name.normalize('NFC') === leaf.normalize('NFC')));
        if (clash) {
          return { code: 'CONFLICT_RENAME_COLLISION', detail: `"${clash}" collides with "${leaf}" (case or Unicode normalization)` };
        }
      }
    }
    return null;
  };
}

function pathSafety(root, rel, checkPath = null) {
  if (checkPath) {
    return checkPath(rel);
  }
  const resolved = resolveSafeProjectPath(root, rel);
  if (!resolved.valid || resolved.internal || resolved.relPath !== normalizePosixPath(rel)) {
    return { code: 'CONFLICT_UNSAFE_PATH', detail: resolved.reason ?? 'path is internal or not canonical' };
  }
  for (const part of rel.split('/')) {
    if (/[<>:"|?*\x00-\x1f\x7f]/.test(part) || /[. ]$/.test(part) || RESERVED_WIN.test(part)) {
      return { code: 'CONFLICT_UNSAFE_PATH', detail: `non-portable or reserved path segment "${part}"` };
    }
  }
  return makePathChecker(root)(rel);
}

function stagedPaths(root) {
  const res = runGit(root, ['diff', '--cached', '--name-only', '-z', '--no-ext-diff', '--no-textconv']);
  return new Set((res.stdout ?? '').split('\0').filter(Boolean).map(normalizePosixPath));
}

function laterTasksTouching(guard, task, rel) {
  const index = loadIndex(guard.store);
  const taskNumber = (id) => Number(String(id).replace(/^task-/, ''));
  const later = index.tasks.filter((t) => taskNumber(t.id) > taskNumber(task.id));
  const hits = [];
  for (const row of later) {
    try {
      const other = loadTask(guard.store, row.id);
      if (other.files[rel]) {
        hits.push(row.id);
      }
    } catch {
      // Unreadable task records surface elsewhere.
    }
  }
  return hits;
}

function refineConflict(guard, task, rel, code, detail) {
  if (code !== 'CONFLICT_CONTENT_CHANGED') {
    return { code, detail };
  }
  const later = laterTasksTouching(guard, task, rel);
  if (later.length > 0) {
    return { code: 'CONFLICT_OVERLAPPING_HUNKS', detail: `${detail}; later task(s) ${later.join(', ')} modified this file` };
  }
  return { code: 'CONFLICT_EXTERNAL_MODIFICATION', detail: `${detail}; the file changed outside this task after it ended` };
}

function decodeText(bytes) {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

// Deterministic candidate construction (used for preview and again, from scratch, at apply time).
export function computeCandidate(store, item, current) {
  if (item.recipe === 'absent') {
    return { ok: true, exists: false, bytes: null };
  }
  if (item.recipe === 'mode') {
    return { ok: true, exists: true, bytes: current.bytes, modeOnly: true };
  }
  if (item.recipe === 'object') {
    return { ok: true, exists: true, bytes: getObject(store, item.sourceObject) };
  }
  if (item.recipe === 'hunks') {
    const text = decodeText(current.bytes ?? Buffer.alloc(0));
    if (text === null) {
      return { ok: false, code: 'CONFLICT_ENCODING_UNSUPPORTED', detail: 'current file is not valid UTF-8' };
    }
    const lines = splitLines(text);
    const located = [];
    for (const hunk of item.hunks) {
      const loc = locateHunk(lines, hunk, { exactEndpoint: item.exactEndpoint });
      if (!loc.ok) {
        return { ok: false, code: loc.code, detail: loc.detail, hunk: hunk.id };
      }
      located.push({ hunk, index: loc.index });
    }
    const applied = applyReverseHunks(lines, located);
    if (!applied.ok) {
      return { ok: false, code: applied.code, detail: applied.detail };
    }
    return { ok: true, exists: true, bytes: Buffer.from(joinLines(applied.lines), 'utf8') };
  }
  return { ok: false, code: 'UNSUPPORTED', detail: `unknown recipe ${item.recipe}` };
}

function baseItem(rel, current) {
  return {
    path: rel,
    action: null,
    recipe: 'none',
    sourceObject: null,
    hunks: [],
    exactEndpoint: false,
    selectedHunks: [],
    skippedHunks: [],
    expectedCurrent: { exists: current.exists, sha256: current.sha256 ?? null },
    expectedResult: null,
    mode: null,
    status: 'ELIGIBLE',
    conflicts: [],
    warnings: [],
    requiresDeletionApproval: false,
  };
}

// Plan one file's recovery from a task delta entry.
function planEntry(guard, task, entry, { hunkIds = null, granularity, checkPath = null }) {
  const rel = entry.path;
  const current = readState(guard.root, rel);
  const item = baseItem(rel, current);
  item.granularity = hunkIds ? 'hunk' : granularity;
  if (entry.mixedExternalEdits || entry.externalDrift === 'UNSEPARABLE') {
    item.warnings.push({ code: 'MIXED_EXTERNAL_EDITS', detail: 'this file also contains edits made outside supported tools during the task; recovering the task contribution may revert them' });
  }
  const unsafe = pathSafety(guard.root, rel, checkPath);
  if (unsafe && !(unsafe.code === 'CONFLICT_RENAME_COLLISION' && current.exists)) {
    item.status = 'CONFLICT';
    item.conflicts.push(unsafe);
    return item;
  }
  if (current.unsafe) {
    item.status = 'CONFLICT';
    item.conflicts.push({ code: current.replaced ? 'CONFLICT_FILE_REPLACED' : 'CONFLICT_UNSAFE_PATH', detail: current.unsafe });
    return item;
  }
  if (entry.coverage === 'CORRUPTED') {
    item.status = 'CONFLICT';
    item.conflicts.push({ code: 'CONFLICT_CORRUPTED_CHECKPOINT', detail: entry.coverageReason });
    return item;
  }
  if (entry.coverage !== 'RECOVERABLE' || !entry.baseline) {
    item.status = 'CONFLICT';
    item.conflicts.push({ code: 'CONFLICT_MISSING_BASELINE', detail: entry.coverageReason ?? `baseline ${entry.baseline?.kind ?? 'missing'}` });
    return item;
  }
  const base = entry.baseline;
  if (base.kind === 'CONTENT') {
    try {
      getObject(guard.store, base.object);
    } catch (error) {
      item.status = 'CONFLICT';
      item.conflicts.push({ code: 'CONFLICT_CORRUPTED_CHECKPOINT', detail: error.message });
      return item;
    }
  }
  const baseSha = base.kind === 'ABSENT' ? null : base.sha256;
  const endSha = entry.end.exists ? entry.end.sha256 : null;
  const atEndpoint = (current.sha256 ?? null) === (endSha ?? null) && current.exists === entry.end.exists;
  const modeDiffers = Boolean(process.platform !== 'win32' && base.kind === 'CONTENT' && base.mode != null && current.exists && current.mode != null && current.mode !== base.mode);
  if ((current.sha256 ?? null) === (baseSha ?? null) && current.exists === (base.kind !== 'ABSENT') && !modeDiffers) {
    item.status = 'NOOP';
    item.action = 'ALREADY_AT_BASELINE';
    item.expectedResult = { ...item.expectedCurrent };
    return item;
  }
  if (!hunkIds && (current.sha256 ?? null) === (baseSha ?? null) && modeDiffers) {
    item.action = 'RESTORE_MODE';
    item.recipe = 'mode';
    item.mode = base.mode;
    item.expectedResult = { exists: true, sha256: base.sha256, mode: base.mode };
    return item;
  }

  if (hunkIds) {
    if (!entry.textual || entry.redacted) {
      item.status = 'UNSUPPORTED';
      item.conflicts.push({ code: 'CONFLICT_ENCODING_UNSUPPORTED', detail: entry.textReason ?? 'hunk recovery requires a textual delta' });
      return item;
    }
    if (!current.exists) {
      item.status = 'CONFLICT';
      item.conflicts.push(refineConflict(guard, task, rel, 'CONFLICT_CONTENT_CHANGED', 'file no longer exists'));
      return item;
    }
    const selected = entry.hunks.filter((h) => hunkIds.includes(h.id));
    return finishHunkItem(guard, task, entry, item, current, selected, atEndpoint, 'REVERT_HUNKS');
  }

  // Whole-file (file- or task-level) recovery of this task's contribution.
  if (base.kind === 'ABSENT') {
    if (!atEndpoint) {
      item.status = 'CONFLICT';
      item.conflicts.push(refineConflict(guard, task, rel, 'CONFLICT_CONTENT_CHANGED', 'file created by the task was modified afterwards'));
      return item;
    }
    item.action = 'REMOVE_CREATED_FILE';
    item.recipe = 'absent';
    item.requiresDeletionApproval = true;
    item.expectedResult = { exists: false, sha256: null };
    return item;
  }
  if (!current.exists) {
    if (entry.end.exists) {
      item.status = 'CONFLICT';
      item.conflicts.push(refineConflict(guard, task, rel, 'CONFLICT_CONTENT_CHANGED', 'file was deleted after the task'));
      return item;
    }
    if (unsafe) {
      item.status = 'CONFLICT';
      item.conflicts.push(entry.renamedTo ? { ...unsafe, code: 'CONFLICT_RENAME_COLLISION' } : unsafe);
      return item;
    }
    item.action = 'RECREATE_DELETED_FILE';
    item.recipe = 'object';
    item.sourceObject = base.object;
    item.mode = base.mode ?? null;
    item.expectedResult = { exists: true, sha256: base.sha256 };
    if (entry.renamedTo) {
      item.warnings.push({ code: 'RENAME_PAIR', detail: `restores the source of a rename to ${entry.renamedTo}; select both paths to fully undo the rename` });
    }
    return item;
  }
  if (!entry.end.exists) {
    item.status = 'CONFLICT';
    item.conflicts.push({ code: 'CONFLICT_FILE_REPLACED', detail: 'the task deleted this file but a different file now exists at the path' });
    return item;
  }
  if (atEndpoint) {
    item.action = 'RESTORE_BASELINE';
    item.recipe = 'object';
    item.sourceObject = base.object;
    item.mode = base.mode ?? null;
    item.expectedResult = { exists: true, sha256: base.sha256 };
    item.selectedHunks = entry.hunks.map((h) => h.id);
    return item;
  }
  if (!entry.textual || entry.redacted) {
    item.status = 'CONFLICT';
    item.conflicts.push(refineConflict(guard, task, rel, 'CONFLICT_CONTENT_CHANGED', `file changed after the task and is not textually separable (${entry.textReason ?? 'non-textual'})`));
    return item;
  }
  return finishHunkItem(guard, task, entry, item, current, entry.hunks, false, 'REVERT_TASK_CONTRIBUTION');
}

function finishHunkItem(guard, task, entry, item, current, selected, atEndpoint, action) {
  const text = decodeText(current.bytes);
  if (text === null) {
    item.status = 'CONFLICT';
    item.conflicts.push({ code: 'CONFLICT_ENCODING_UNSUPPORTED', detail: 'current file is not valid UTF-8' });
    return item;
  }
  const lines = splitLines(text);
  const eligible = [];
  for (const hunk of selected) {
    const loc = locateHunk(lines, hunk, { exactEndpoint: atEndpoint });
    if (loc.ok) {
      eligible.push(hunk);
    } else {
      const refined = refineConflict(guard, task, entry.path, loc.code, loc.detail);
      item.skippedHunks.push({ id: hunk.id, ...refined });
    }
  }
  item.action = action;
  item.recipe = 'hunks';
  item.exactEndpoint = atEndpoint;
  item.hunks = eligible;
  item.selectedHunks = eligible.map((h) => h.id);
  if (eligible.length === 0) {
    item.status = 'CONFLICT';
    item.conflicts.push(...item.skippedHunks.map((s) => ({ code: s.code, detail: `${s.id}: ${s.detail}` })));
    item.hunks = [];
    return item;
  }
  const candidate = computeCandidate(guard.store, item, current);
  if (!candidate.ok) {
    item.status = 'CONFLICT';
    item.conflicts.push({ code: candidate.code, detail: candidate.detail });
    item.hunks = [];
    return item;
  }
  if (containsSecret(candidate.bytes) && !containsSecret(current.bytes)) {
    item.status = 'CONFLICT';
    item.conflicts.push({ code: 'CONFLICT_UNSAFE_PATH', detail: 'recovery result would introduce credential-shaped content' });
    return item;
  }
  item.expectedResult = { exists: true, sha256: sha256Hex(candidate.bytes) };
  if (item.skippedHunks.length > 0) {
    item.status = 'PARTIAL';
  }
  const kept = entry.hunks.filter((h) => !item.selectedHunks.includes(h.id));
  item.warnings.push(...dependencyWarnings(eligible, kept, candidate.bytes.toString('utf8')));
  return item;
}

function planOperation(guard, task, ledger, opId) {
  if (!guard.policy.checkpoints.history || !guard.policy.recovery.granularity.includes('operation')) {
    throw new TaskError('UNSUPPORTED', 'Operation recovery requires checkpoints.history: true and "operation" in recovery.granularity.');
  }
  const pre = ledger.records.find((r) => r.type === 'operation' && r.phase === 'pre' && r.opId === opId);
  const post = ledger.records.find((r) => r.type === 'operation' && r.phase === 'post' && r.opId === opId);
  if (!pre || !post || !pre.preObjects || !post.postObjects) {
    throw new TaskError('UNSUPPORTED', `Operation ${opId} has no recorded intermediate history (pre and post states are both required).`);
  }
  const laterOps = ledger.records.filter((r) => r.type === 'operation' && r.phase === 'post' && r.seq > post.seq);
  const items = [];
  for (const rel of post.paths) {
    const current = readState(guard.root, rel);
    const item = baseItem(rel, current);
    item.granularity = 'operation';
    const before = pre.preObjects[rel];
    const after = post.postObjects[rel];
    const unsafe = pathSafety(guard.root, rel);
    if (unsafe && !(unsafe.code === 'CONFLICT_RENAME_COLLISION' && current.exists)) {
      item.status = 'CONFLICT';
      item.conflicts.push(unsafe);
      items.push(item);
      continue;
    }
    if (!before || !after || (before.exists && !before.object) || (after.exists && !after.object)) {
      item.status = 'CONFLICT';
      item.conflicts.push({ code: 'CONFLICT_MISSING_BASELINE', detail: 'intermediate state not retained (excluded by size or secret policy)' });
      items.push(item);
      continue;
    }
    if ((before.sha256 ?? null) === (after.sha256 ?? null)) {
      item.status = 'NOOP';
      item.action = 'OPERATION_DID_NOT_CHANGE_FILE';
      item.expectedResult = { ...item.expectedCurrent };
      items.push(item);
      continue;
    }
    const atPost = (current.sha256 ?? null) === (after.sha256 ?? null) && current.exists === after.exists;
    const dependent = laterOps.filter((r) => r.paths.includes(rel)).map((r) => r.opId);
    if (!before.exists || !after.exists) {
      if (!atPost) {
        item.status = 'CONFLICT';
        item.conflicts.push({ code: 'CONFLICT_DEPENDENT_OPERATION', detail: `file changed after ${opId}${dependent.length ? ` (by ${dependent.join(', ')})` : ''}` });
      } else if (!before.exists) {
        item.action = 'REMOVE_CREATED_FILE';
        item.recipe = 'absent';
        item.requiresDeletionApproval = true;
        item.expectedResult = { exists: false, sha256: null };
      } else {
        try {
          getObject(guard.store, before.object);
        } catch (error) {
          item.status = 'CONFLICT';
          item.conflicts.push({ code: 'CONFLICT_CORRUPTED_CHECKPOINT', detail: error.message });
          items.push(item);
          continue;
        }
        item.action = 'RECREATE_DELETED_FILE';
        item.recipe = 'object';
        item.sourceObject = before.object;
        item.mode = before.mode ?? null;
        item.expectedResult = { exists: true, sha256: before.sha256 };
      }
      items.push(item);
      continue;
    }
    let beforeBytes;
    let afterBytes;
    try {
      beforeBytes = getObject(guard.store, before.object);
      afterBytes = getObject(guard.store, after.object);
    } catch (error) {
      item.status = 'CONFLICT';
      item.conflicts.push({ code: 'CONFLICT_CORRUPTED_CHECKPOINT', detail: error.message });
      items.push(item);
      continue;
    }
    const delta = buildTextDelta({
      taskId: `${task.id}/${opId}`,
      path: rel,
      baseBytes: beforeBytes,
      endBytes: afterBytes,
      baseSha: before.sha256,
      endSha: after.sha256,
    });
    if (!delta.textual) {
      if (atPost) {
        item.action = 'RESTORE_PRE_OPERATION';
        item.recipe = 'object';
        item.sourceObject = before.object;
        item.mode = before.mode ?? null;
        item.expectedResult = { exists: true, sha256: before.sha256 };
      } else {
        item.status = 'CONFLICT';
        item.conflicts.push({ code: 'CONFLICT_DEPENDENT_OPERATION', detail: `non-textual file changed after ${opId}` });
      }
      items.push(item);
      continue;
    }
    const entry = { path: rel, hunks: delta.hunks, textual: true };
    const planned = finishHunkItem(guard, task, entry, item, current, delta.hunks, atPost, 'REVERT_OPERATION');
    for (const s of planned.skippedHunks) {
      s.code = 'CONFLICT_DEPENDENT_OPERATION';
      s.detail = `${s.detail}${dependent.length ? `; later operation(s) ${dependent.join(', ')} edited this file` : ''}`;
    }
    for (const c of planned.conflicts) {
      if (['CONFLICT_OVERLAPPING_HUNKS', 'CONFLICT_EXTERNAL_MODIFICATION', 'CONFLICT_CONTENT_CHANGED'].includes(c.code)) {
        c.code = 'CONFLICT_DEPENDENT_OPERATION';
      }
    }
    items.push(planned);
  }
  return items;
}

function finalizePlan(guard, task, { kind, selection, items, sourceRecoveryId = null, excluded = [], gitState = null }) {
  const { head, branch } = gitState?.head !== undefined ? gitState : currentHeadAndBranch(guard.root);
  const index = gitState?.index ?? parseIndexStage(guard.root);
  const staged = gitState?.staged ?? stagedPaths(guard.root);
  const planConflicts = [];
  if (task.baseline.branch && branch !== task.baseline.branch) {
    planConflicts.push({ code: 'CONFLICT_BRANCH_CHANGED', detail: `task baseline branch ${task.baseline.branch}, current branch ${branch}` });
  }
  const seen = new Map();
  for (const item of items) {
    const fold = item.path.normalize('NFC').toLowerCase();
    if (seen.has(fold) && seen.get(fold) !== item.path) {
      item.status = 'CONFLICT';
      item.conflicts.push({ code: 'CONFLICT_UNSAFE_PATH', detail: `case/Unicode collision with ${seen.get(fold)}` });
    }
    seen.set(fold, item.path);
    item.indexEntry = index[item.path] ?? null;
    if (staged.has(item.path)) {
      item.warnings.push({ code: 'STAGED_CHANGES_PRESENT', detail: 'the Git index is never modified; staged content for this path is preserved as-is' });
    }
    if (planConflicts.length > 0 && ['ELIGIBLE', 'PARTIAL'].includes(item.status)) {
      item.status = 'CONFLICT';
      item.conflicts.push(...planConflicts);
    }
  }
  const eligible = items.filter((i) => ['ELIGIBLE', 'PARTIAL'].includes(i.status));
  const plan = {
    formatVersion: 1,
    kind,
    taskId: task.id,
    taskName: task.name,
    taskStatus: task.status,
    sourceRecoveryId,
    createdAt: new Date().toISOString(),
    policySha256: guard.policySha256,
    head,
    branch,
    selection,
    items,
    summary: {
      files: items.length,
      eligible: eligible.length,
      partial: items.filter((i) => i.status === 'PARTIAL').length,
      conflicts: items.filter((i) => i.status === 'CONFLICT').length,
      unsupported: items.filter((i) => i.status === 'UNSUPPORTED').length,
      noop: items.filter((i) => i.status === 'NOOP').length,
      hunksToRevert: eligible.reduce((n, i) => n + (i.recipe === 'hunks' ? i.hunks.length : i.selectedHunks.length), 0),
      skippedHunks: items.reduce((n, i) => n + i.skippedHunks.length, 0),
      deletions: eligible.filter((i) => i.requiresDeletionApproval).map((i) => i.path),
      dependencyWarnings: items.reduce((n, i) => n + i.warnings.filter((w) => w.code === 'DEPENDENCY_POSSIBLE' || w.code === 'ADJACENT_HUNKS').length, 0),
    },
    planConflicts,
    excluded,
    requiresDeletionApproval: eligible.some((i) => i.requiresDeletionApproval),
    requiresFreshVerification: eligible.length > 0,
    authorization: 'llmkit-task recovery apply <plan-id> --confirm <token> (developer only; refused inside agent runtimes and blocked by llmkit hooks)',
  };
  return withTaskLock(guard.store, () => {
    const idx = loadIndex(guard.store);
    plan.planId = nextId(idx, 'plan');
    const digest = savePlan(guard.store, plan);
    saveIndex(guard.store, idx);
    return { ...plan, digest, confirmToken: confirmationToken(digest) };
  });
}

export function buildUndoPlan(root, { taskId, files = [], hunks = [], operation = null, outsideScope = false, externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = guardFor(root, { externalStateDir, secret, env });
  if (!taskId) {
    throw new TaskError('INVALID_INPUT', 'A task id is required (see `llmkit-task list`).');
  }
  const selectorCount = [Boolean(operation), hunks.length > 0, files.length > 0, Boolean(outsideScope)].filter(Boolean).length;
  if (selectorCount > 1) {
    throw new TaskError('INVALID_INPUT', 'Specify at most one recovery selector: --file, --hunk, --operation, or --outside-scope.');
  }
  const task = loadTask(guard.store, taskId);
  const granularity = guard.policy.recovery.granularity;
  const selection = { files: files.map(normalizePosixPath), hunks, operation, outsideScope };
  const checkPath = makePathChecker(guard.root);
  const gitOut = {};
  const delta = operation
    ? null
    : loadTaskDelta(guard, task, {
        filterPaths: selection.files.length > 0 && task.status === 'ACTIVE' ? selection.files : null,
        gitOut,
      });
  let items = [];
  let excluded = [];
  if (operation) {
    items = planOperation(guard, task, loadLedger(guard.store, task.id), operation);
  } else if (hunks.length > 0) {
    if (!granularity.includes('hunk')) {
      throw new TaskError('UNSUPPORTED', 'Hunk-level recovery is disabled by recovery.granularity.');
    }
    const byFile = new Map();
    for (const id of hunks) {
      const entry = delta.files.find((e) => e.netChange && e.hunks.some((h) => h.id === id));
      if (!entry) {
        throw new TaskError('INVALID_INPUT', `Unknown hunk ${id} for ${task.id}; run \`llmkit-task diff ${task.id}\` to list hunk ids.`);
      }
      byFile.set(entry, [...(byFile.get(entry) ?? []), id]);
    }
    for (const [entry, ids] of byFile) {
      items.push(planEntry(guard, task, entry, { hunkIds: ids, granularity: 'hunk', checkPath }));
    }
  } else {
    const attributed = (e) => e.attribution === 'OBSERVED_AGENT_OPERATION' || e.attribution === 'OBSERVED_DURING_TASK';
    let entries = delta.files.filter((e) => e.netChange);
    if (files.length > 0) {
      if (!granularity.includes('file')) {
        throw new TaskError('UNSUPPORTED', 'File-level recovery is disabled by recovery.granularity.');
      }
      const wanted = selection.files;
      for (const w of wanted) {
        if (!entries.some((e) => e.path === w)) {
          throw new TaskError('INVALID_INPUT', `"${w}" is not part of ${task.id}'s net delta.`);
        }
      }
      entries = entries.filter((e) => wanted.includes(e.path));
    } else if (outsideScope) {
      entries = entries.filter((e) => !e.inScope && (e.attribution === 'OBSERVED_AGENT_OPERATION' || e.attribution === 'OBSERVED_DURING_TASK'));
      if (entries.length === 0) {
        throw new TaskError('INVALID_INPUT', `No established scope violations in ${task.id} (only changes recorded outside the task scope are selected; unrelated edits inside the scope cannot be detected automatically).`);
      }
    } else if (!granularity.includes('task')) {
      throw new TaskError('UNSUPPORTED', 'Task-level recovery is disabled by recovery.granularity.');
    } else {
      // Task-level recovery only reverses changes attributed to the task; unattributed edits need an explicit --file.
      excluded = entries.filter((e) => !attributed(e)).map((e) => ({ path: e.path, reason: 'unattributed change (not observed as a task operation); select it explicitly with --file to recover it' }));
      entries = entries.filter(attributed);
    }
    items = entries.map((e) => planEntry(guard, task, e, { granularity: files.length ? 'file' : outsideScope ? 'outside-scope' : 'task', checkPath }));
  }
  return finalizePlan(guard, task, { kind: 'task-undo', selection, items, excluded, gitState: gitOut.head !== undefined ? gitOut : null });
}

export function buildRecoveryUndoPlan(root, { recoveryId, externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = guardFor(root, { externalStateDir, secret, env });
  const journal = loadJournal(guard.store, recoveryId);
  const task = loadTask(guard.store, journal.taskId);
  const checkPath = makePathChecker(guard.root);
  const items = [];
  for (const j of journal.items.filter((i) => i.status === 'VERIFIED')) {
    const current = readState(guard.root, j.path);
    const item = baseItem(j.path, current);
    item.granularity = 'recovery';
    const unsafe = pathSafety(guard.root, j.path, checkPath);
    const atPost = (current.sha256 ?? null) === (j.expectedResult.sha256 ?? null) && current.exists === j.expectedResult.exists;
    if (current.unsafe || (unsafe && !(unsafe.code === 'CONFLICT_RENAME_COLLISION' && current.exists))) {
      item.status = 'CONFLICT';
      item.conflicts.push(unsafe ?? { code: 'CONFLICT_UNSAFE_PATH', detail: current.unsafe });
    } else if (!atPost) {
      item.status = 'CONFLICT';
      item.conflicts.push({ code: 'CONFLICT_CONTENT_CHANGED', detail: `file changed after ${recoveryId} was applied` });
    } else if (j.preRecovery.exists && !j.preRecovery.object) {
      item.status = 'CONFLICT';
      item.conflicts.push({ code: 'CONFLICT_MISSING_BASELINE', detail: `pre-recovery state was not preserved (${j.preRecovery.reason ?? 'excluded'})` });
    } else if (!j.preRecovery.exists) {
      item.action = 'REMOVE_FILE';
      item.recipe = 'absent';
      item.requiresDeletionApproval = true;
      item.expectedResult = { exists: false, sha256: null };
    } else {
      try {
        getObject(guard.store, j.preRecovery.object);
        item.action = 'RESTORE_PRE_RECOVERY';
        item.recipe = 'object';
        item.sourceObject = j.preRecovery.object;
        item.mode = j.preRecovery.mode ?? null;
        item.expectedResult = { exists: true, sha256: j.preRecovery.sha256 };
      } catch (error) {
        item.status = 'CONFLICT';
        item.conflicts.push({ code: 'CONFLICT_CORRUPTED_CHECKPOINT', detail: error.message });
      }
    }
    items.push(item);
  }
  if (items.length === 0) {
    throw new TaskError('INVALID_INPUT', `${recoveryId} has no verified file changes to undo.`);
  }
  return finalizePlan(guard, task, { kind: 'recovery-undo', selection: { recoveryId }, items, sourceRecoveryId: recoveryId });
}

function writeAtomically(abs, bytes, mode) {
  const dir = dirname(abs);
  const tmp = join(dir, `.llmkit-recover-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, bytes);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    if (mode !== null && mode !== undefined && process.platform !== 'win32') {
      chmodSync(tmp, mode);
    }
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, abs);
        return;
      } catch (error) {
        if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code) && attempt < 4) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1));
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    throw error;
  }
}

function preserveCurrent(store, rel, current, maxBytes) {
  if (!current.exists) {
    return { exists: false, sha256: null, object: null };
  }
  if (isSensitivePath(rel)) {
    return { exists: true, sha256: current.sha256, object: null, mode: current.mode, reason: 'credential-like path is not stored' };
  }
  if (current.bytes.length > maxBytes) {
    return { exists: true, sha256: current.sha256, object: null, mode: current.mode, reason: 'exceeds checkpoints.maxFileBytes' };
  }
  if (containsSecret(current.bytes)) {
    return { exists: true, sha256: current.sha256, object: null, mode: current.mode, reason: 'credential-shaped content is not stored' };
  }
  return { exists: true, sha256: current.sha256, object: putObject(store, current.bytes).sha, mode: current.mode };
}

export function applyRecoveryPlan(
  root,
  { planId, confirm = null, approveDeletions = false, acceptUnpreserved = false, externalStateDir = null, secret = null, env = process.env, faultInjection = null } = {},
) {
  refuseInsideAgent('Recovery application', env);
  const guard = guardFor(root, { externalStateDir, secret, env });
  return withTaskLock(guard.store, () => {
    const { plan, digest } = loadPlan(guard.store, planId);
    const token = confirmationToken(digest);
    if (confirm !== token) {
      throw new TaskError('AUTHORIZATION_REFUSED', `Authorization token mismatch for ${planId}; inspect the preview with \`llmkit-task recovery show-plan ${planId}\` and pass its exact --confirm token.`);
    }
    const index = loadIndex(guard.store);
    if ((index.usedPlans ?? []).includes(planId)) {
      throw new TaskError('INVALID_INPUT', `${planId} was already applied; plans are single-use. Generate a new preview.`);
    }
    if (index.activeTaskId && index.activeTaskId !== plan.taskId) {
      throw new TaskError('CONFLICT', `Task ${index.activeTaskId} is active; finish or abandon it before recovering ${plan.taskId}.`);
    }
    if (plan.policySha256 !== guard.policySha256) {
      throw new TaskError('CONFLICT', 'PLAN_INVALIDATED: the Diff Guard policy changed after the preview; regenerate the plan.');
    }
    const { head, branch } = currentHeadAndBranch(guard.root);
    if (branch !== plan.branch || head !== plan.head) {
      throw new TaskError('CONFLICT', `PLAN_INVALIDATED (CONFLICT_BRANCH_CHANGED): HEAD/branch changed since preview (${plan.branch}@${String(plan.head).slice(0, 8)} -> ${branch}@${String(head).slice(0, 8)}).`);
    }
    const eligible = plan.items.filter((i) => ['ELIGIBLE', 'PARTIAL'].includes(i.status));
    if (eligible.length === 0) {
      throw new TaskError('CONFLICT', `${planId} has no eligible items (conflicts: ${plan.summary.conflicts}).`);
    }
    if (eligible.some((i) => i.requiresDeletionApproval) && !approveDeletions) {
      throw new TaskError('AUTHORIZATION_REFUSED', `${planId} removes file(s) ${plan.summary.deletions.join(', ')}; pass --approve-deletions to authorize.`);
    }
    const task = loadTask(guard.store, plan.taskId);
    const indexNow = parseIndexStage(guard.root);
    const checkPath = makePathChecker(guard.root);
    // Validate every target before writing any pre-recovery object or mutating any file.
    const validated = [];
    for (const item of eligible) {
      const unsafe = pathSafety(guard.root, item.path, checkPath);
      if (unsafe && !(unsafe.code === 'CONFLICT_RENAME_COLLISION' && item.expectedCurrent.exists)) {
        throw new TaskError('CONFLICT', `PLAN_INVALIDATED (${unsafe.code}) for ${item.path}: ${unsafe.detail}`);
      }
      const current = readState(guard.root, item.path);
      if (current.unsafe) {
        throw new TaskError('CONFLICT', `PLAN_INVALIDATED (CONFLICT_UNSAFE_PATH) for ${item.path}: ${current.unsafe}`);
      }
      if (current.exists !== item.expectedCurrent.exists || (current.sha256 ?? null) !== (item.expectedCurrent.sha256 ?? null)) {
        throw new TaskError('CONFLICT', `PLAN_INVALIDATED (CONFLICT_CONTENT_CHANGED): ${item.path} changed after the preview; regenerate the plan.`);
      }
      const idxEntry = indexNow[item.path] ?? null;
      if (JSON.stringify(idxEntry) !== JSON.stringify(item.indexEntry ?? null)) {
        throw new TaskError('CONFLICT', `PLAN_INVALIDATED (CONFLICT_INDEX_CHANGED): the Git index entry for ${item.path} changed after the preview.`);
      }
      let candidate;
      try {
        candidate = computeCandidate(guard.store, item, current);
      } catch (error) {
        throw new TaskError('CONFLICT', `PLAN_INVALIDATED (CONFLICT_CORRUPTED_CHECKPOINT) for ${item.path}: ${error.message}`);
      }
      if (!candidate.ok) {
        throw new TaskError('CONFLICT', `PLAN_INVALIDATED (${candidate.code}) for ${item.path}: ${candidate.detail}`);
      }
      const resultSha = candidate.exists ? sha256Hex(candidate.bytes) : null;
      if (candidate.exists !== item.expectedResult.exists || resultSha !== (item.expectedResult.sha256 ?? null)) {
        throw new TaskError('CONFLICT', `PLAN_INVALIDATED: recomputed result for ${item.path} does not match the previewed hash.`);
      }
      validated.push({ item, current, candidate });
    }
    const prepared = [];
    for (const entry of validated) {
      const preRecovery = preserveCurrent(guard.store, entry.item.path, entry.current, guard.policy.checkpoints.maxFileBytes);
      if (preRecovery.exists && !preRecovery.object && !acceptUnpreserved) {
        throw new TaskError(
          'AUTHORIZATION_REFUSED',
          `Current contents of ${entry.item.path} cannot be preserved for recovery-of-recovery (${preRecovery.reason}); pass --accept-unpreserved to proceed anyway.`,
        );
      }
      prepared.push({ ...entry, preRecovery });
    }

    const recoveryId = nextId(index, 'recovery');
    index.usedPlans = [...(index.usedPlans ?? []), planId];
    saveIndex(guard.store, index);
    const completedDelta = task.status === 'ACTIVE' ? null : loadTaskDelta(guard, task);
    const fingerprintPaths = completedDelta
      ? completedDelta.files.map((e) => e.path)
      : [...new Set([...Object.keys(task.files), ...eligible.map((i) => i.path)])];
    const preKnown = Object.fromEntries(prepared.map(({ item, current }) => [item.path, current.exists ? current.sha256 : null]));
    const previousFingerprint = currentFingerprintFor(guard, task, fingerprintPaths, { head, knownShas: preKnown });
    const journal = {
      recoveryId,
      planId,
      planDigest: digest,
      kind: plan.kind,
      taskId: plan.taskId,
      startedAt: new Date().toISOString(),
      finishedAt: null,
      status: 'APPLYING',
      items: prepared.map(({ item, preRecovery }) => ({
        path: item.path,
        action: item.action,
        status: 'PENDING',
        selectedHunks: item.selectedHunks,
        skippedHunks: item.skippedHunks.map((s) => s.id),
        preRecovery,
        expectedResult: item.expectedResult,
        error: null,
      })),
      skipped: plan.items.filter((i) => !['ELIGIBLE', 'PARTIAL'].includes(i.status)).map((i) => ({ path: i.path, status: i.status, conflicts: i.conflicts })),
    };
    saveJournal(guard.store, journal);
    // Link the transaction to the task before mutating so an interruption stays visible.
    const linked = loadTask(guard.store, plan.taskId);
    linked.recoveries = [...(linked.recoveries ?? []), recoveryId];
    saveTask(guard.store, linked);

    const postKnown = { ...preKnown };
    for (let n = 0; n < prepared.length; n++) {
      const { item, current, candidate } = prepared[n];
      const row = journal.items[n];
      row.status = 'APPLYING';
      appendJournalEvent(guard.store, recoveryId, { index: n, path: item.path, status: 'APPLYING' });
      if (faultInjection?.interruptAfter === n) {
        throw new Error(`fault injection: interrupted while applying ${item.path}`);
      }
      try {
        // Time-of-use revalidation of identity and content immediately before mutation.
        assertNoLinkSegments(guard.root, item.path.split('/').slice(0, -1).join('/') || '');
        const now = readState(guard.root, item.path);
        if (now.unsafe || now.exists !== current.exists || (now.sha256 ?? null) !== (current.sha256 ?? null) || (now.exists && (now.dev !== current.dev || now.ino !== current.ino))) {
          throw new Error('CONFLICT_EXTERNAL_MODIFICATION: file changed between validation and mutation');
        }
        const abs = join(guard.root, ...item.path.split('/'));
        if (!candidate.exists) {
          unlinkSync(abs);
        } else if (candidate.modeOnly) {
          if (process.platform !== 'win32' && item.mode != null) {
            chmodSync(abs, item.mode);
          }
        } else {
          if (!now.exists) {
            mkdirSync(dirname(abs), { recursive: true });
            assertNoLinkSegments(guard.root, item.path.split('/').slice(0, -1).join('/') || '');
          }
          writeAtomically(abs, candidate.bytes, item.mode ?? current.mode ?? null);
        }
        row.status = 'APPLIED';
        const after = readState(guard.root, item.path);
        const modeOk = process.platform === 'win32' || item.expectedResult.mode == null || after.mode === item.expectedResult.mode;
        row.status = after.exists === item.expectedResult.exists && (after.sha256 ?? null) === (item.expectedResult.sha256 ?? null) && modeOk ? 'VERIFIED' : 'FAILED';
        postKnown[item.path] = after.exists ? after.sha256 : null;
        if (row.status === 'FAILED') {
          row.error = 'post-write hash verification failed';
        }
      } catch (error) {
        row.status = 'FAILED';
        row.error = error.message;
      }
      appendJournalEvent(guard.store, recoveryId, { index: n, path: item.path, status: row.status, error: row.error });
    }
    const verified = journal.items.filter((i) => i.status === 'VERIFIED').length;
    journal.status = verified === journal.items.length ? (journal.skipped.length > 0 || plan.summary.partial > 0 ? 'PARTIAL' : 'COMPLETED') : verified > 0 ? 'PARTIAL' : 'FAILED';
    journal.finishedAt = new Date().toISOString();
    saveJournal(guard.store, journal);
    clearJournalEvents(guard.store, recoveryId);

    const fresh = loadTask(guard.store, plan.taskId);
    for (const [n, row] of journal.items.entries()) {
      if (row.status !== 'VERIFIED' || !fresh.files[row.path]) {
        continue;
      }
      fresh.files[row.path].lastKnownSha = row.expectedResult.sha256 ?? null;
      if (fresh.status === 'ACTIVE' && fresh.files[row.path].lastAgentState) {
        const { item, candidate } = prepared[n];
        if (!candidate.exists) {
          fresh.files[row.path].lastAgentState = { exists: false, sha256: null, object: null };
        } else if (item.recipe === 'object' && item.sourceObject) {
          fresh.files[row.path].lastAgentState = { exists: true, sha256: row.expectedResult.sha256, object: item.sourceObject };
        } else {
          const kept = preserveCurrent(guard.store, row.path, { exists: true, bytes: candidate.bytes, sha256: row.expectedResult.sha256 }, guard.policy.checkpoints.maxFileBytes);
          fresh.files[row.path].lastAgentState = { exists: kept.exists, sha256: kept.sha256 ?? null, object: kept.object ?? null };
        }
      }
    }
    fresh.recoveryState = verified === 0 ? 'RECOVERY_CONFLICT' : recomputeRecoveryState(guard, fresh, completedDelta);
    saveTask(guard.store, fresh);
    const newFingerprint = currentFingerprintFor(guard, fresh, fingerprintPaths, { head, knownShas: postKnown });
    appendLedger(guard.store, fresh.id, [
      {
        type: 'recovery',
        recoveryId,
        planId,
        planDigest: digest,
        kind: plan.kind,
        status: journal.status,
        files: journal.items.map((i) => ({ path: i.path, status: i.status, hunks: i.selectedHunks })),
      },
      { type: 'evidence-invalidated', recoveryId, previousFingerprint, newFingerprint, reason: 'recovery changed task files; prior verification no longer matches (TEST_EVIDENCE_STALE)' },
    ]);
    return {
      ok: journal.status === 'COMPLETED',
      recoveryId,
      planId,
      taskId: plan.taskId,
      status: journal.status,
      items: journal.items.map((i) => ({ path: i.path, action: i.action, status: i.status, hunks: i.selectedHunks, error: i.error })),
      skipped: journal.skipped,
      recoveryState: fresh.recoveryState,
      verification: 'TEST_EVIDENCE_STALE: re-run `llmkit-task verify` before treating the recovered state as verified.',
      undoCommand: `llmkit-task recovery undo ${recoveryId} --dry-run`,
    };
  });
}

export function recoveryHistory(root, { taskId = null, externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = guardFor(root, { externalStateDir, secret, env });
  const index = loadIndex(guard.store);
  const ids = taskId ? loadTask(guard.store, taskId).recoveries ?? [] : index.tasks.flatMap((t) => {
    try {
      return loadTask(guard.store, t.id).recoveries ?? [];
    } catch {
      return [];
    }
  });
  return ids.map((id) => {
    try {
      const j = loadJournal(guard.store, id);
      return { recoveryId: id, taskId: j.taskId, planId: j.planId, kind: j.kind, status: j.status, startedAt: j.startedAt, finishedAt: j.finishedAt, files: j.items.map((i) => ({ path: i.path, status: i.status })) };
    } catch (error) {
      return { recoveryId: id, status: 'UNREADABLE', error: error.message };
    }
  });
}

export function showRecovery(root, { recoveryId, externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = guardFor(root, { externalStateDir, secret, env });
  return loadJournal(guard.store, recoveryId);
}

export function showPlan(root, { planId, externalStateDir = null, secret = null, env = process.env } = {}) {
  const guard = guardFor(root, { externalStateDir, secret, env });
  const { plan, digest } = loadPlan(guard.store, planId);
  const used = (loadIndex(guard.store).usedPlans ?? []).includes(planId);
  return { ...plan, digest, confirmToken: confirmationToken(digest), used };
}

export { IntegrityError };
