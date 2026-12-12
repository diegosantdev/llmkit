// Deterministic line diff, immutable hunk model and conflict-aware reverse application.
// Zero dependencies: Myers O((N+M)D) diff with bounded trace memory and a deterministic fallback.
import { createHash } from 'node:crypto';

export const PATCH_FORMAT_VERSION = 1;
export const CONTEXT_LINES = 3;
const MAX_EDIT_DISTANCE = 2000;
const BINARY_SNIFF_BYTES = 8000;

const sha256Hex = (value) => createHash('sha256').update(value).digest('hex');

// Classify bytes as text (strict UTF-8, BOM preserved), binary or unsupported text encoding.
export function classifyContent(bytes) {
  if (bytes === null || bytes === undefined) {
    return { kind: 'absent', eol: 'none', bom: false };
  }
  if (bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff))) {
    return { kind: 'unsupported-encoding', eol: 'unknown', bom: true, reason: 'UTF-16 byte order mark' };
  }
  const sniff = bytes.subarray(0, Math.min(bytes.length, BINARY_SNIFF_BYTES));
  if (sniff.includes(0)) {
    return { kind: 'binary', eol: 'unknown', bom: false };
  }
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { kind: 'unsupported-encoding', eol: 'unknown', bom: false, reason: 'not valid UTF-8' };
  }
  const crlf = (text.match(/\r\n/g) ?? []).length;
  const lf = (text.match(/\n/g) ?? []).length - crlf;
  const eol = crlf === 0 && lf === 0 ? 'none' : crlf > 0 && lf > 0 ? 'mixed' : crlf > 0 ? 'crlf' : 'lf';
  return { kind: 'text', eol, bom: text.charCodeAt(0) === 0xfeff, text };
}

// Split keeping line terminators so CRLF/LF and a missing final newline round-trip byte-exactly.
export function splitLines(text) {
  if (!text) {
    return [];
  }
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

export function joinLines(lines) {
  return lines.join('');
}

function intern(a, b) {
  const table = new Map();
  const map = (line) => {
    let id = table.get(line);
    if (id === undefined) {
      id = table.size;
      table.set(line, id);
    }
    return id;
  };
  return [Int32Array.from(a, map), Int32Array.from(b, map)];
}

// Returns an edit script of ['=', '-', '+'] operations between integer sequences a and b.
function myers(a, b) {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  if (max === 0) {
    return [];
  }
  const offset = max + 1;
  const v = new Int32Array(2 * max + 3);
  const trace = [];
  let found = -1;
  for (let d = 0; d <= Math.min(max, MAX_EDIT_DISTANCE); d++) {
    for (let k = -d; k <= d; k += 2) {
      let x;
      if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
        x = v[offset + k + 1];
      } else {
        x = v[offset + k - 1] + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[offset + k] = x;
      if (x >= n && y >= m) {
        found = d;
        break;
      }
    }
    trace.push(v.slice(offset - d, offset + d + 1));
    if (found >= 0) {
      break;
    }
  }
  if (found < 0) {
    return null; // Edit distance too large: caller falls back to one deterministic replacement hunk.
  }
  const get = (window, d, k) => window[k + d];
  const ops = [];
  let x = n;
  let y = m;
  for (let d = found; d > 0; d--) {
    const prev = trace[d - 1];
    const k = x - y;
    const prevK = k === -d || (k !== d && get(prev, d - 1, k - 1) < get(prev, d - 1, k + 1)) ? k + 1 : k - 1;
    const prevX = get(prev, d - 1, prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      ops.push('=');
      x--;
      y--;
    }
    ops.push(prevK === k + 1 ? '+' : '-');
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    ops.push('=');
    x--;
    y--;
  }
  return ops.reverse();
}

// Compute raw hunks (0-based line indices) between line arrays.
export function diffLines(oldLines, newLines) {
  let prefix = 0;
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++;
  }
  const a = oldLines.slice(prefix, oldLines.length - suffix);
  const b = newLines.slice(prefix, newLines.length - suffix);
  if (a.length === 0 && b.length === 0) {
    return { hunks: [], fallback: false };
  }
  const [ia, ib] = intern(a, b);
  const ops = myers(ia, ib);
  if (!ops) {
    return {
      hunks: [{ oldStart: prefix, oldLines: a, newStart: prefix, newLines: b }],
      fallback: true,
    };
  }
  const hunks = [];
  let ai = 0;
  let bi = 0;
  let current = null;
  for (const op of ops) {
    if (op === '=') {
      if (current) {
        hunks.push(current);
        current = null;
      }
      ai++;
      bi++;
      continue;
    }
    if (!current) {
      current = { oldStart: prefix + ai, oldLines: [], newStart: prefix + bi, newLines: [] };
    }
    if (op === '-') {
      current.oldLines.push(a[ai++]);
    } else {
      current.newLines.push(b[bi++]);
    }
  }
  if (current) {
    hunks.push(current);
  }
  return { hunks, fallback: false };
}

export function hunkId(parts) {
  return 'h' + sha256Hex(JSON.stringify([PATCH_FORMAT_VERSION, ...parts])).slice(0, 12);
}

// Build the immutable per-file textual delta between a baseline and an endpoint.
export function buildTextDelta({ taskId, path, baseBytes, endBytes, baseSha = null, endSha = null }) {
  const base = classifyContent(baseBytes);
  const end = classifyContent(endBytes);
  const result = {
    formatVersion: PATCH_FORMAT_VERSION,
    textual: false,
    reason: null,
    baseEncoding: base.kind,
    endEncoding: end.kind,
    baseEol: base.eol,
    endEol: end.eol,
    added: 0,
    removed: 0,
    hunks: [],
    fallback: false,
  };
  for (const side of [base, end]) {
    if (side.kind === 'binary') {
      result.reason = 'binary content: whole-file recovery only';
      return result;
    }
    if (side.kind === 'unsupported-encoding') {
      result.reason = `unsupported text encoding (${side.reason}): whole-file recovery only`;
      return result;
    }
  }
  const oldLines = splitLines(base.text ?? '');
  const newLines = splitLines(end.text ?? '');
  const { hunks, fallback } = diffLines(oldLines, newLines);
  result.textual = true;
  result.fallback = fallback;
  const seen = new Map();
  for (const h of hunks) {
    const ctxBefore = newLines.slice(Math.max(0, h.newStart - CONTEXT_LINES), h.newStart);
    const afterStart = h.newStart + h.newLines.length;
    const ctxAfter = newLines.slice(afterStart, afterStart + CONTEXT_LINES);
    const key = JSON.stringify([h.oldLines, h.newLines, ctxBefore, ctxAfter]);
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    result.hunks.push({
      id: hunkId([taskId, path, baseSha, endSha, h.oldLines, h.newLines, ctxBefore, ctxAfter, occurrence]),
      oldStart: h.oldStart,
      oldCount: h.oldLines.length,
      newStart: h.newStart,
      newCount: h.newLines.length,
      preimage: h.oldLines,
      postimage: h.newLines,
      ctxBefore,
      ctxAfter,
      anchoredStart: h.newStart - ctxBefore.length === 0,
      anchoredEnd: afterStart + ctxAfter.length === newLines.length,
    });
    result.added += h.newLines.length;
    result.removed += h.oldLines.length;
  }
  return result;
}

function matchesAt(lines, index, needle) {
  if (index < 0 || index + needle.length > lines.length) {
    return false;
  }
  for (let i = 0; i < needle.length; i++) {
    if (lines[index + i] !== needle[i]) {
      return false;
    }
  }
  return true;
}

// Locate a hunk's postimage in the current file. Never guesses between repeated occurrences.
export function locateHunk(currentLines, hunk, { exactEndpoint = false } = {}) {
  if (exactEndpoint) {
    if (matchesAt(currentLines, hunk.newStart, hunk.postimage)) {
      return { ok: true, index: hunk.newStart };
    }
    return { ok: false, code: 'CONFLICT_CONTENT_CHANGED', detail: 'endpoint hash matched but postimage was not found at its recorded position' };
  }
  const needle = [...hunk.ctxBefore, ...hunk.postimage, ...hunk.ctxAfter];
  if (needle.length === 0) {
    return { ok: false, code: 'CONFLICT_AMBIGUOUS_CONTEXT', detail: 'hunk has no postimage or context to anchor against a modified file' };
  }
  const pinStart = Boolean(hunk.anchoredStart && hunk.ctxBefore.length === 0 && hunk.postimage.length === 0);
  const pinEnd = Boolean(hunk.anchoredEnd && hunk.ctxAfter.length === 0 && hunk.postimage.length === 0);
  const candidates = [];
  for (let i = 0; i + needle.length <= currentLines.length; i++) {
    if (pinStart && i !== 0) {
      break;
    }
    if (pinEnd && i + needle.length !== currentLines.length) {
      continue;
    }
    if (matchesAt(currentLines, i, needle)) {
      candidates.push(i + hunk.ctxBefore.length);
      if (candidates.length > 1) {
        break;
      }
    }
  }
  if (candidates.length === 1) {
    return { ok: true, index: candidates[0] };
  }
  if (candidates.length > 1) {
    return { ok: false, code: 'CONFLICT_AMBIGUOUS_CONTEXT', detail: 'the hunk postimage and context occur more than once in the current file' };
  }
  return { ok: false, code: 'CONFLICT_CONTENT_CHANGED', detail: 'the hunk postimage or its surrounding context changed after the task' };
}

// Apply the inverse of several located hunks bottom-up; rejects overlapping regions.
export function applyReverseHunks(currentLines, located) {
  const sorted = [...located].sort((x, y) => y.index - x.index);
  for (let i = 1; i < sorted.length; i++) {
    const upper = sorted[i];
    const lower = sorted[i - 1];
    const upperEnd = upper.index + upper.hunk.postimage.length;
    if (upperEnd > lower.index || (upperEnd === lower.index && upper.hunk.postimage.length === 0 && lower.hunk.postimage.length === 0)) {
      return { ok: false, code: 'CONFLICT_OVERLAPPING_HUNKS', detail: `hunks ${upper.hunk.id} and ${lower.hunk.id} overlap in the current file` };
    }
  }
  const lines = [...currentLines];
  for (const item of sorted) {
    lines.splice(item.index, item.hunk.postimage.length, ...item.hunk.preimage);
  }
  return { ok: true, lines };
}

const DECLARATION_RE =
  /\b(?:function\*?|class|def|const|let|var|interface|type|enum|func|fn|struct)\s+([A-Za-z_$][\w$]{2,})/g;

function declaredIdentifiers(lines) {
  const names = new Set();
  for (const line of lines) {
    for (const match of line.matchAll(DECLARATION_RE)) {
      names.add(match[1]);
    }
  }
  return names;
}

// Static identifier scan for dependency hints between reverted and remaining hunks.
export function dependencyWarnings(revertedHunks, keptHunks, resultText) {
  const warnings = [];
  for (const hunk of revertedHunks) {
    for (const name of declaredIdentifiers(hunk.postimage)) {
      const re = new RegExp(`(?<![\\w$])${name.replace(/[$]/g, '\\$')}(?![\\w$])`);
      if (re.test(resultText)) {
        warnings.push({
          code: 'DEPENDENCY_POSSIBLE',
          hunk: hunk.id,
          detail: `identifier "${name}" declared by reverted hunk ${hunk.id} is still referenced after recovery`,
        });
      }
    }
    for (const kept of keptHunks) {
      const gap = Math.min(
        Math.abs(kept.newStart - (hunk.newStart + hunk.newCount)),
        Math.abs(hunk.newStart - (kept.newStart + kept.newCount)),
      );
      if (gap <= CONTEXT_LINES) {
        warnings.push({
          code: 'ADJACENT_HUNKS',
          hunk: hunk.id,
          detail: `reverted hunk ${hunk.id} is within ${CONTEXT_LINES} lines of kept hunk ${kept.id}; review together`,
        });
      }
    }
  }
  return warnings;
}
