// Deterministic test-command classification, anti-masking detection and evidence chain.
import { createHash } from 'node:crypto';
import {
  EVIDENCE_FILE,
  atomicWriteJson,
  canonicalJson,
  sealEnvelope,
  stateFilePath,
  verifyEnvelope,
  withLock,
} from './store.mjs';

const BUILTIN_TEST_PATTERNS = [
  { name: 'npm-test', re: /^\s*(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|check)(?:\s|$)/i },
  { name: 'node-test', re: /^\s*node(?:\.exe)?\s+(?:[^\n]*\s)?--test(?:\s|$)/i },
  { name: 'vitest', re: /^\s*(?:npx\s+|pnpm\s+exec\s+|yarn\s+)?vitest(?:\s+(?:run|related))?(?:\s|$)/i },
  { name: 'jest', re: /^\s*(?:npx\s+|pnpm\s+exec\s+|yarn\s+)?jest(?:\s|$)/i },
  { name: 'mocha', re: /^\s*(?:npx\s+|pnpm\s+exec\s+|yarn\s+)?mocha(?:\s|$)/i },
  { name: 'pytest', re: /^\s*(?:python3?|py)?\s*(?:-m\s+)?pytest(?:\s|$)/i },
  { name: 'unittest', re: /^\s*(?:python3?|py)\s+-m\s+unittest(?:\s|$)/i },
  { name: 'go-test', re: /^\s*go\s+test(?:\s|$)/i },
  { name: 'cargo-test', re: /^\s*cargo\s+test(?:\s|$)/i },
  { name: 'dotnet-test', re: /^\s*dotnet\s+test(?:\s|$)/i },
  { name: 'maven-gradle-test', re: /^\s*(?:mvn|gradle|\.\/gradlew)\s+test(?:\s|$)/i },
];

// Commands that mask non-zero exit codes or bypass real test assertions cannot count as passing evidence.
const FAILURE_MASKING_PATTERNS = [
  { id: 'or-true', re: /\|\|\s*(?:true|:|exit\s+0|echo\b|write-host\b|write-output\b|\$true\b)/i },
  { id: 'trailing-exit-zero', re: /[;\n]\s*(?:true|exit\s+0|\$true|\$\?)\s*$/i },
  { id: 'ps-silently-continue', re: /-ErrorAction\s+SilentlyContinue/i },
  { id: 'ps-try-catch-swallow', re: /\btry\s*\{[\s\S]*\}\s*catch\s*\{\s*[\s\S]*?\}/i },
  { id: 'ps-false-guard', re: /\bif\s*\(\s*(?:\$false|false|0)\s*\)/i },
  { id: 'pass-with-no-tests', re: /--passWithNoTests\b/i },
  { id: 'ps-lastexitcode-reset', re: /\$global:LASTEXITCODE\s*=\s*0|\$LASTEXITCODE\s*=\s*0/i },
  { id: 'subshell-if-swallow', re: /^\s*if\s+[^;]+;\s*then\s+true\b/i },
];

const NON_EXECUTING_TEST_FLAGS_RE =
  /(?:^|\s)(?:--help|-h|--version|-V|--collect-only|--co|--listTests|--list-tests|-list\b|--dry-run|--only-list)(?:\s|$|=)/i;
const NODE_EVAL_FLAG_RE = /(?:^|\s)(?:-e|--eval|-p|--print)(?:\s|$|=)/;

export function detectFailureMasking(command) {
  if (typeof command !== 'string') {
    return [];
  }
  return FAILURE_MASKING_PATTERNS.filter((p) => p.re.test(command)).map((p) => p.id);
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function stripTrailingComment(segment) {
  return segment.replace(/\s+#.*$/, '').trim();
}

export function classifyTestCommand(command, customCommands = []) {
  if (typeof command !== 'string' || !command.trim()) {
    return null;
  }
  const trimmed = command.trim();
  const masking = [...detectFailureMasking(trimmed)];

  // Split chained statements while keeping track of the separator following each segment.
  const parts = trimmed.split(/(&&|;|\r?\n)/);
  const entries = [];
  for (let i = 0; i < parts.length; i += 2) {
    const text = (parts[i] ?? '').trim();
    const sepAfter = (parts[i + 1] ?? '').trim();
    if (text) {
      entries.push({ text, sepAfter });
    }
  }

  let matchedRunner = null;
  let matchedSegment = null;
  let matchedIndex = -1;

  for (let idx = 0; idx < entries.length; idx++) {
    const rawSegment = entries[idx].text;
    // Strip leading env assignments or PowerShell call operator (&).
    const clean = stripTrailingComment(rawSegment).replace(/^(?:[A-Za-z_]\w*=\S+\s+)+/, '');
    for (const custom of customCommands) {
      const pattern = new RegExp(`^${escapeRegExp(custom)}(?:\\s|$)`, 'i');
      if (pattern.test(clean)) {
        matchedRunner = `custom:${custom}`;
        matchedSegment = clean;
        matchedIndex = idx;
        break;
      }
    }
    if (matchedRunner) {
      break;
    }
    for (const entry of BUILTIN_TEST_PATTERNS) {
      if (entry.re.test(clean)) {
        matchedRunner = entry.name;
        matchedSegment = clean;
        matchedIndex = idx;
        break;
      }
    }
    if (matchedRunner) {
      break;
    }
  }

  if (!matchedRunner) {
    return null;
  }

  // Reject pipelines after a test command (pipes mask failing exit codes without pipefail / in PowerShell).
  const withoutOr = matchedSegment.replace(/\|\|/g, ' ');
  if (/\|/.test(withoutOr) && !masking.includes('piped-exit-masking')) {
    masking.push('piped-exit-masking');
  }

  // Reject non-executing flags (--help, --version, --collect-only, --listTests, node -e ... --test).
  if (
    NON_EXECUTING_TEST_FLAGS_RE.test(matchedSegment) ||
    (matchedRunner === 'node-test' && NODE_EVAL_FLAG_RE.test(matchedSegment))
  ) {
    if (!masking.includes('non-executing-test-flag')) {
      masking.push('non-executing-test-flag');
    }
  }

  // Reject trailing commands after the test runner so neither exit status nor post-test diff can be spoofed.
  if (matchedIndex < entries.length - 1) {
    const sep = entries[matchedIndex].sepAfter;
    const reason = sep === '&&' ? 'post-test-chained-command' : 'trailing-command-masks-exit';
    if (!masking.includes(reason)) {
      masking.push(reason);
    }
  }

  // Distinguish targeted single-file test runs from project-wide test suites.
  const targeted =
    /(?:--test-name-pattern|-t\s|-k\s|--grep|\b\S+\.(?:test|spec)\.[cm]?[jt]sx?\b|\btest_\S+\.py\b)/i.test(
      matchedSegment,
    );

  return {
    runner: matchedRunner,
    segment: matchedSegment,
    masked: masking.length > 0,
    maskingReasons: masking,
    scope: targeted ? 'targeted' : 'suite',
  };
}

const ZERO_TESTS_RE =
  /(?:\btests\s+0\b|\bcollected\s+0\s+items\b|\bno\s+tests?\s+(?:ran|found|executed)\b|\bno\s+test\s+files\s+found\b|\[no\s+test\s+files\]|\b0\s+passing\b|\b0\s+passed\b(?!.*\b[1-9]\d*\s+passed\b))/i;

const SHELL_OR_RUNNER_ERROR_RE =
  /(?:PSSecurityException|CommandNotFoundException|UnauthorizedAccess|AssertionError|ERR_TEST_FAILURE|ERR_ASSERTION|✖\s+failing\s+tests:|npm\s+ERR!|Traceback\s+\(most\s+recent\s+call\s+last\):|SyntaxError:|ReferenceError:|TypeError:)/i;

// Inspect textual runner output to reject zero-test runs and handle hosts (like Codex 0.173.0 Bash)
// whose PostToolUse payload provides raw stdout/stderr without a structured numeric exitCode.
export function inspectTestOutput(runner, outputText) {
  if (typeof outputText !== 'string' || !outputText.trim()) {
    return { exitCode: null, exitSource: 'unverified', zeroTests: false, note: null };
  }
  const text = outputText;

  if (ZERO_TESTS_RE.test(text)) {
    return {
      exitCode: null,
      exitSource: 'zero-tests-rejected',
      zeroTests: true,
      note: 'Test runner reported zero executed tests; cannot count as passing verification evidence.',
    };
  }

  // Explicit host-formatted exit code header (e.g. "Exit code: 0").
  const headerExit = text.match(/^Exit code:\s*(\d+)\b/m);
  if (headerExit) {
    return {
      exitCode: Number(headerExit[1]),
      exitSource: 'host-exit-header',
      zeroTests: false,
      note: null,
    };
  }

  // Node native test runner summary (`node --test`, `npm test`, `npm run check`)
  const nodeTests = text.match(/\btests\s+(\d+)\b/i);
  const nodePass = text.match(/\bpass\s+(\d+)\b/i);
  const nodeFail = text.match(/\bfail\s+(\d+)\b/i);
  const nodeCancelled = text.match(/\bcancelled\s+(\d+)\b/i);
  if (nodeTests && nodePass && nodeFail) {
    const total = Number(nodeTests[1]);
    const passed = Number(nodePass[1]);
    const failed = Number(nodeFail[1]);
    const cancelled = Number(nodeCancelled?.[1] ?? 0);
    if (total === 0) {
      return {
        exitCode: null,
        exitSource: 'zero-tests-rejected',
        zeroTests: true,
        note: 'Node test runner reported 0 tests executed.',
      };
    }
    if (failed > 0 || cancelled > 0 || SHELL_OR_RUNNER_ERROR_RE.test(text)) {
      return { exitCode: 1, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
    if (passed >= 1 && failed === 0 && cancelled === 0) {
      return { exitCode: 0, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
  }

  if (SHELL_OR_RUNNER_ERROR_RE.test(text)) {
    return { exitCode: 1, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
  }

  // Pytest summary (e.g. "3 passed in 0.12s")
  if (runner === 'pytest' || /\bpytest\b/i.test(runner ?? '')) {
    if (/\b\d+\s+(?:failed|errors?)\b/i.test(text)) {
      return { exitCode: 1, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
    if (/\b[1-9]\d*\s+passed\b/i.test(text)) {
      return { exitCode: 0, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
  }

  // Vitest / Jest summary
  if (['vitest', 'jest', 'npm-test'].includes(runner)) {
    if (/\bTests?:\s*.*\b[1-9]\d*\s+failed\b/i.test(text) || /\bFAIL\s+\S+/m.test(text)) {
      return { exitCode: 1, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
    if (/\bTests?:\s*.*\b[1-9]\d*\s+passed\b/i.test(text)) {
      return { exitCode: 0, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
  }

  // Go test summary
  if (runner === 'go-test') {
    if (/^FAIL\b/m.test(text)) {
      return { exitCode: 1, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
    if (/^(?:ok\s+\S+|PASS)$/m.test(text)) {
      return { exitCode: 0, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
  }

  // Cargo test summary
  if (runner === 'cargo-test') {
    if (/test result:\s*FAILED\./i.test(text)) {
      return { exitCode: 1, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
    if (/test result:\s*ok\.\s+[1-9]\d*\s+passed;\s+0\s+failed;/i.test(text)) {
      return { exitCode: 0, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
  }

  // Dotnet test summary
  if (runner === 'dotnet-test') {
    if (/Failed!\s+-\s+Failed:\s*[1-9]\d*/i.test(text)) {
      return { exitCode: 1, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
    if (/Passed!\s+-\s+Failed:\s*0,\s*Passed:\s*[1-9]\d*/i.test(text)) {
      return { exitCode: 0, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
  }

  // Mocha summary
  if (runner === 'mocha' || runner === 'npm-test') {
    if (/\b[1-9]\d*\s+failing\b/i.test(text)) {
      return { exitCode: 1, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
    if (/\b[1-9]\d*\s+passing\b/i.test(text)) {
      return { exitCode: 0, exitSource: 'runner-summary-heuristic', zeroTests: false, note: null };
    }
  }

  return { exitCode: null, exitSource: 'unverified', zeroTests: false, note: null };
}

function chainHash(prevHash, record) {
  return (
    'sha256:' +
    createHash('sha256')
      .update(`${prevHash}|${JSON.stringify(canonicalJson(record))}`)
      .digest('hex')
  );
}

export function loadEvidence(projectRoot, { externalStateDir = null, secret = null } = {}) {
  const file = stateFilePath(projectRoot, EVIDENCE_FILE, externalStateDir);
  const env = verifyEnvelope(file, 'test-evidence', { secret });
  if (!env.exists) {
    return { exists: false, valid: true, records: [], chainHead: 'genesis', error: null };
  }
  if (!env.valid) {
    return { exists: true, valid: false, records: [], chainHead: null, error: env.error };
  }
  const { records, chainHead } = env.payload;
  if (!Array.isArray(records)) {
    return { exists: true, valid: false, records: [], chainHead: null, error: 'Malformed test evidence records array' };
  }
  let cursor = 'genesis';
  for (const entry of records) {
    if (!entry || typeof entry !== 'object' || typeof entry.recordDigest !== 'string') {
      return { exists: true, valid: false, records: [], chainHead: null, error: 'Malformed test evidence entry' };
    }
    const { recordDigest, ...body } = entry;
    const expected = chainHash(cursor, body);
    if (recordDigest !== expected) {
      return {
        exists: true,
        valid: false,
        records: [],
        chainHead: null,
        error: 'Test evidence hash chain broken (record modified or deleted)',
      };
    }
    cursor = recordDigest;
  }
  if (chainHead !== cursor) {
    return {
      exists: true,
      valid: false,
      records: [],
      chainHead: null,
      error: 'Test evidence chainHead mismatch',
    };
  }
  return { exists: true, valid: true, records, chainHead, error: null };
}

export function appendTestEvidence(
  projectRoot,
  {
    sessionId,
    command,
    runner,
    scope,
    exitCode,
    exitSource = 'host-exit-code',
    masked = false,
    maskingReasons = [],
    diffFingerprint,
    changedFilesAtRun = [],
  },
  { externalStateDir = null, secret = null } = {},
) {
  return withLock(
    projectRoot,
    () => {
      const current = loadEvidence(projectRoot, { externalStateDir, secret });
      if (current.exists && !current.valid) {
        throw new Error(`Cannot append test evidence: ${current.error}`);
      }
      const passed = exitCode === 0 && !masked;
      const body = {
        sessionId,
        timestamp: new Date().toISOString(),
        command,
        runner,
        scope,
        exitCode,
        exitSource,
        executed: true,
        masked,
        maskingReasons,
        passed,
        diffFingerprint,
        changedFilesAtRun: [...changedFilesAtRun].sort(),
      };
      const recordDigest = chainHash(current.chainHead, body);
      const nextRecords = [...current.records, { ...body, recordDigest }];
      const envelope = sealEnvelope(
        'test-evidence',
        { sessionId, chainHead: recordDigest, records: nextRecords },
        { secret },
      );
      atomicWriteJson(stateFilePath(projectRoot, EVIDENCE_FILE, externalStateDir), envelope);
      return { ...body, recordDigest };
    },
    { externalStateDir },
  );
}

export function summarizeEvidence(evidenceState, { sessionId, currentDiffFingerprint, hasCodeChanges }) {
  if (!evidenceState.valid) {
    return {
      valid: false,
      tampered: true,
      error: evidenceState.error,
      testsExecuted: 0,
      testsPassed: 0,
      maskedAttempts: 0,
      freshForCurrentDiff: false,
      stale: false,
      verifiedScope: 'none',
      latestRun: null,
      note: 'Test evidence integrity check failed; recorded runs cannot be trusted.',
    };
  }

  const sessionRecords = evidenceState.records.filter((r) => !sessionId || r.sessionId === sessionId);
  const executed = sessionRecords.length;
  const maskedAttempts = sessionRecords.filter((r) => r.masked).length;
  const passedRuns = sessionRecords.filter((r) => r.passed && !r.masked);
  const latestRun = sessionRecords.at(-1) ?? null;
  const freshPassing = passedRuns.filter((r) => r.diffFingerprint === currentDiffFingerprint);
  const freshForCurrentDiff = freshPassing.length > 0;
  const stale = passedRuns.length > 0 && !freshForCurrentDiff;

  let verifiedScope = 'none';
  if (freshPassing.some((r) => r.scope === 'suite')) {
    verifiedScope = 'project-suite';
  } else if (freshPassing.length > 0) {
    verifiedScope = 'targeted-tests-only';
  }

  let note;
  if (!hasCodeChanges) {
    note = 'No code changes requiring test execution since baseline.';
  } else if (freshForCurrentDiff) {
    note =
      `Recorded test command passed (exit 0) for current diff fingerprint (${verifiedScope}); ` +
      'passing a command confirms that check ran cleanly and does not guarantee absence of bugs or untested paths.';
  } else if (stale) {
    note = 'Earlier passing test evidence was invalidated by subsequent code changes.';
  } else if (maskedAttempts > 0) {
    note = 'Failure-masking test command detected and rejected as valid verification evidence.';
  } else if (executed > 0) {
    note = 'Tests were executed during this session, but no unmasked run passed (exit 0) on the current diff.';
  } else {
    note = 'No test execution recorded for the current code changes.';
  }

  return {
    valid: true,
    tampered: false,
    error: null,
    testsExecuted: executed,
    testsPassed: passedRuns.length,
    maskedAttempts,
    freshForCurrentDiff,
    stale,
    verifiedScope,
    latestRun,
    note,
  };
}
