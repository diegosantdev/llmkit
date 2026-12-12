// Task Guard persistent state: per-worktree task index, task records, tamper-evident ledgers,
// immutable deltas, recovery plans/journals and a content-addressed checkpoint object store.
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import {
  assertNoLinkSegments,
  atomicWriteJson,
  canonicalJson,
  sealEnvelope,
  stateDirectory,
  verifyEnvelope,
  withLock,
} from '../diff-guard/store.mjs';

export const TASK_LOCK_FILE = 'task-guard.lock';
export const TASK_ID_RE = /^task-\d{3,6}$/;
export const PLAN_ID_RE = /^plan-\d{3,6}$/;
export const RECOVERY_ID_RE = /^recovery-\d{3,6}$/;
const SHA_RE = /^[0-9a-f]{64}$/;

export class InputError extends Error {
  constructor(message) {
    super(message);
    this.code = 'INVALID_INPUT';
  }
}

export class IntegrityError extends Error {
  constructor(message) {
    super(message);
    this.code = 'INTEGRITY';
  }
}

export const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

export function worktreeKey(root) {
  const normalized = process.platform === 'win32' ? root.toLowerCase() : root;
  return 'wt-' + sha256Hex(normalized).slice(0, 16);
}

export function openTaskStore(root, { externalStateDir = null, secret = null } = {}) {
  const stateDir = stateDirectory(root, externalStateDir);
  const key = worktreeKey(root);
  const rel = (...parts) => ['tasks', key, ...parts].join('/');
  const file = (...parts) => assertNoLinkSegments(stateDir, rel(...parts));
  return { root, stateDir, key, secret, externalStateDir, file, rel };
}

export function withTaskLock(store, fn) {
  return withLock(store.root, fn, { externalStateDir: store.externalStateDir, lockName: TASK_LOCK_FILE });
}

function readEnvelope(store, path, kind) {
  const res = verifyEnvelope(path, kind, { secret: store.secret });
  if (!res.valid) {
    throw new IntegrityError(res.error);
  }
  return res.exists ? res.payload : null;
}

function writeEnvelope(store, path, kind, payload) {
  const envelope = sealEnvelope(kind, payload, { secret: store.secret });
  atomicWriteJson(path, envelope);
  return envelope;
}

// Task index and records

export function loadIndex(store) {
  const payload = readEnvelope(store, store.file('index.json'), 'task-index');
  return (
    payload ?? {
      worktreeRoot: store.root,
      counters: { task: 0, plan: 0, recovery: 0 },
      activeTaskId: null,
      tasks: [],
      usedPlans: [],
    }
  );
}

export function saveIndex(store, index) {
  writeEnvelope(store, store.file('index.json'), 'task-index', index);
}

export function nextId(index, kind) {
  index.counters[kind] = (index.counters[kind] ?? 0) + 1;
  return `${kind}-${String(index.counters[kind]).padStart(3, '0')}`;
}

export function assertTaskId(id) {
  if (typeof id !== 'string' || !TASK_ID_RE.test(id)) {
    throw new InputError(`Invalid task id: ${id}`);
  }
  return id;
}

export function loadTask(store, taskId) {
  assertTaskId(taskId);
  const payload = readEnvelope(store, store.file(taskId, 'task.json'), 'task');
  if (!payload) {
    throw new InputError(`Unknown task: ${taskId}`);
  }
  if (payload.id !== taskId) {
    throw new IntegrityError(`Task record id mismatch for ${taskId}`);
  }
  return payload;
}

export function saveTask(store, task) {
  assertTaskId(task.id);
  writeEnvelope(store, store.file(task.id, 'task.json'), 'task', task);
}

// Immutable per-task Git baseline: written once at task start so task.json stays small.
export function saveBaseline(store, taskId, baseline) {
  const path = store.file(assertTaskId(taskId), 'baseline.json');
  if (existsSync(path)) {
    throw new IntegrityError(`Immutable task baseline already exists for ${taskId}`);
  }
  const envelope = writeEnvelope(store, path, 'task-baseline', baseline);
  return envelope.integrity.digest;
}

export function loadBaseline(store, taskId) {
  return readEnvelope(store, store.file(assertTaskId(taskId), 'baseline.json'), 'task-baseline');
}

// Immutable historical delta: written exactly once when a task ends.
export function saveDelta(store, taskId, delta) {
  const path = store.file(assertTaskId(taskId), 'delta.json');
  if (existsSync(path)) {
    throw new IntegrityError(`Immutable task delta already exists for ${taskId}`);
  }
  const envelope = writeEnvelope(store, path, 'task-delta', delta);
  return envelope.integrity.digest;
}

export function loadDelta(store, taskId) {
  return readEnvelope(store, store.file(assertTaskId(taskId), 'delta.json'), 'task-delta');
}

// Tamper-evident operation ledger (hash chain inside a sealed envelope)

function chainHash(prev, record) {
  return 'sha256:' + sha256Hex(`${prev}|${JSON.stringify(canonicalJson(record))}`);
}

export function loadLedger(store, taskId) {
  const payload = readEnvelope(store, store.file(assertTaskId(taskId), 'ledger.json'), 'task-ledger');
  if (!payload) {
    return { taskId, chainHead: 'genesis', records: [] };
  }
  let cursor = 'genesis';
  for (const entry of payload.records ?? []) {
    const { recordDigest, ...body } = entry;
    if (recordDigest !== chainHash(cursor, body)) {
      throw new IntegrityError(`Task ledger hash chain broken for ${taskId}`);
    }
    cursor = recordDigest;
  }
  if (cursor !== payload.chainHead) {
    throw new IntegrityError(`Task ledger chain head mismatch for ${taskId}`);
  }
  return payload;
}

// Must be called while holding the task lock.
export function appendLedger(store, taskId, records) {
  const ledger = loadLedger(store, taskId);
  let head = ledger.chainHead;
  const appended = [];
  for (const record of Array.isArray(records) ? records : [records]) {
    const body = { seq: ledger.records.length + appended.length + 1, at: new Date().toISOString(), ...record };
    head = chainHash(head, body);
    appended.push({ ...body, recordDigest: head });
  }
  const next = { taskId, chainHead: head, records: [...ledger.records, ...appended] };
  writeEnvelope(store, store.file(taskId, 'ledger.json'), 'task-ledger', next);
  return appended;
}

// Recovery plans and journals

export function savePlan(store, plan) {
  if (!PLAN_ID_RE.test(plan.planId)) {
    throw new InputError(`Invalid plan id: ${plan.planId}`);
  }
  const path = store.file('plans', `${plan.planId}.json`);
  if (existsSync(path)) {
    throw new IntegrityError(`Recovery plan already exists: ${plan.planId}`);
  }
  const envelope = writeEnvelope(store, path, 'recovery-plan', plan);
  return envelope.integrity.digest;
}

export function loadPlan(store, planId) {
  if (typeof planId !== 'string' || !PLAN_ID_RE.test(planId)) {
    throw new InputError(`Invalid plan id: ${planId}`);
  }
  const path = store.file('plans', `${planId}.json`);
  const res = verifyEnvelope(path, 'recovery-plan', { secret: store.secret });
  if (!res.valid) {
    throw new IntegrityError(`Recovery plan ${planId} failed integrity verification: ${res.error}`);
  }
  if (!res.exists) {
    throw new InputError(`Unknown recovery plan: ${planId}`);
  }
  return { plan: res.payload, digest: res.digest };
}

export function confirmationToken(digest) {
  return String(digest).replace(/^sha256:/, '').slice(0, 12);
}

export function saveJournal(store, journal) {
  if (!RECOVERY_ID_RE.test(journal.recoveryId)) {
    throw new InputError(`Invalid recovery id: ${journal.recoveryId}`);
  }
  writeEnvelope(store, store.file('recoveries', `${journal.recoveryId}.json`), 'recovery-journal', journal);
}

function journalEventsPath(store, recoveryId) {
  if (typeof recoveryId !== 'string' || !RECOVERY_ID_RE.test(recoveryId)) {
    throw new InputError(`Invalid recovery id: ${recoveryId}`);
  }
  return store.file('recoveries', `${recoveryId}.events.ndjson`);
}

export function appendJournalEvent(store, recoveryId, event) {
  const path = journalEventsPath(store, recoveryId);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, JSON.stringify({ at: new Date().toISOString(), ...event }) + '\n', { encoding: 'utf8', mode: 0o600 });
}

export function clearJournalEvents(store, recoveryId) {
  const path = journalEventsPath(store, recoveryId);
  try {
    if (existsSync(path)) {
      unlinkSync(path);
    }
  } catch {
    // Best-effort cleanup after the final sealed journal is written.
  }
}

export function loadJournal(store, recoveryId) {
  if (typeof recoveryId !== 'string' || !RECOVERY_ID_RE.test(recoveryId)) {
    throw new InputError(`Invalid recovery id: ${recoveryId}`);
  }
  const payload = readEnvelope(store, store.file('recoveries', `${recoveryId}.json`), 'recovery-journal');
  if (!payload) {
    throw new InputError(`Unknown recovery: ${recoveryId}`);
  }
  // If a transaction was interrupted mid-loop, replay its append-only item transitions.
  if (payload.status === 'APPLYING') {
    const evPath = journalEventsPath(store, recoveryId);
    if (existsSync(evPath)) {
      const st = lstatSync(evPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new IntegrityError(`Recovery event log is not a regular file: ${recoveryId}`);
      }
      for (const line of readFileSync(evPath, 'utf8').split(/\r?\n/)) {
        if (!line.trim()) {
          continue;
        }
        try {
          const ev = JSON.parse(line);
          if (Number.isInteger(ev.index) && payload.items[ev.index] && typeof ev.status === 'string') {
            payload.items[ev.index].status = ev.status;
            if (ev.error !== undefined) {
              payload.items[ev.index].error = ev.error;
            }
          }
        } catch {
          // Ignore a partially written trailing line after abrupt crash.
        }
      }
    }
  }
  return payload;
}

// Content-addressed object store (gzip on disk, SHA-256 of the original bytes as address)

function objectPath(store, sha) {
  if (!SHA_RE.test(sha)) {
    throw new IntegrityError(`Invalid object address: ${sha}`);
  }
  return assertNoLinkSegments(store.stateDir, `objects/${sha.slice(0, 2)}/${sha}.gz`);
}

export function putObject(store, bytes) {
  const sha = sha256Hex(bytes);
  const target = objectPath(store, sha);
  if (existsSync(target)) {
    return { sha, stored: false, size: lstatSync(target).size };
  }
  mkdirSync(dirname(target), { recursive: true });
  const tmp = join(dirname(target), `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`);
  const data = gzipSync(bytes, { level: 1 });
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeFileSync(fd, data);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, target);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // ignore
    }
    if (!existsSync(target)) {
      throw error;
    }
  }
  return { sha, stored: true, size: data.length };
}

export function getObject(store, sha) {
  const path = objectPath(store, sha);
  let data;
  try {
    const st = lstatSync(path);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new IntegrityError(`Checkpoint object is not a regular file: ${sha}`);
    }
    data = gunzipSync(readFileSync(path));
  } catch (error) {
    if (error instanceof IntegrityError) {
      throw error;
    }
    throw new IntegrityError(`Checkpoint object ${sha.slice(0, 12)} is missing or corrupted (${error.code ?? error.message})`);
  }
  if (sha256Hex(data) !== sha) {
    throw new IntegrityError(`Checkpoint object ${sha.slice(0, 12)} failed SHA-256 verification`);
  }
  return data;
}

export function objectExists(store, sha) {
  try {
    return existsSync(objectPath(store, sha));
  } catch {
    return false;
  }
}
