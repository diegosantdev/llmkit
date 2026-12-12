#!/usr/bin/env node
// Offline smoke test for the Codex hook launchers. Does not install or trust any hook.
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const hookPath = './hooks/codex.json';
const matcher = '^(Bash|apply_patch)$';

export const HOOK_SCRIPT_FILES = [
  'scripts/hooks/codex-pre-tool.mjs',
  'scripts/hooks/codex-post-tool.mjs',
  'scripts/hooks/codex-stop.mjs',
  'scripts/hooks/diff-hook-common.mjs',
  'scripts/hooks/guard-bash.mjs',
  'scripts/hooks/secret-scan.mjs',
  'scripts/diff-guard.mjs',
  'scripts/checkpoint.mjs',
  'scripts/diff-guard/policy.mjs',
  'scripts/diff-guard/store.mjs',
  'scripts/diff-guard/git-inspect.mjs',
  'scripts/diff-guard/evidence.mjs',
  'scripts/diff-guard/evaluator.mjs',
  'scripts/tasks/engine.mjs',
  'scripts/tasks/store.mjs',
  'scripts/tasks/textdiff.mjs',
];

const EVENT_SPECS = [
  {
    event: 'PreToolUse',
    entry: 'scripts/hooks/codex-pre-tool.mjs',
    matcher,
    timeout: 10,
    statusMessage: 'Checking llmkit guardrails',
  },
  {
    event: 'PostToolUse',
    entry: 'scripts/hooks/codex-post-tool.mjs',
    matcher,
    timeout: 15,
    statusMessage: 'Inspecting llmkit diff and test evidence',
  },
  {
    event: 'Stop',
    entry: 'scripts/hooks/codex-stop.mjs',
    matcher: null,
    timeout: 15,
    statusMessage: 'Running llmkit Completion Guard',
  },
];

// PLUGIN_ROOT is read inside Node so shell quoting and spaces never corrupt the path.
const pluginCommand = (entry) =>
  `node --input-type=commonjs -e "const p=require('node:path'),u=require('node:url');` +
  `import(u.pathToFileURL(p.join(process.env.PLUGIN_ROOT,'${entry}')).href).then(m=>m.run())"`;

function ensure(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

export function inspectCodexHooks(directory = root) {
  const base = realpathSync.native(directory);

  function local(path) {
    const file = join(base, path);
    const part = relative(base, realpathSync.native(file));
    ensure(
      part && !isAbsolute(part) && part !== '..' && !part.startsWith(`..${sep}`) && lstatSync(file).isFile(),
      `Expected a regular local file: ${path}`,
    );
    return file;
  }

  const readJson = (path) => JSON.parse(readFileSync(local(path), 'utf8'));
  const pkg = readJson('package.json');
  const plugin = readJson('.codex-plugin/plugin.json');

  // Keep only the compatibility manifest: a root plugin.json shadows it in Codex 0.167.0-alpha.3.2+.
  ensure(
    !existsSync(join(base, 'plugin.json')),
    'A portable root manifest would shadow the tested Codex compatibility manifest',
  );
  ensure(
    plugin.name === pkg.name && plugin.version === pkg.version,
    'Codex manifest identity differs from package.json',
  );
  ensure(plugin.skills === './skills/', 'Codex manifest must explicitly reference ./skills/');
  ensure(plugin.hooks === hookPath, 'Codex manifest must explicitly reference hooks/codex.json');

  const config = readJson(hookPath).hooks;
  ensure(config && typeof config === 'object' && !Array.isArray(config), 'Codex hooks object required');
  const expectedEvents = EVENT_SPECS.map((s) => s.event).sort();
  ensure(
    JSON.stringify(Object.keys(config).sort()) === JSON.stringify(expectedEvents),
    `Codex hooks must configure exactly ${expectedEvents.join(', ')}`,
  );

  const commands = {};
  for (const spec of EVENT_SPECS) {
    const groups = config[spec.event];
    const group = groups?.[0];
    const handler = group?.hooks?.[0];
    ensure(groups?.length === 1 && group?.hooks?.length === 1, `Codex ${spec.event} must have one hook group with one handler`);
    if (spec.matcher !== null) {
      ensure(group.matcher === spec.matcher, `Codex ${spec.event} must match ${spec.matcher}`);
    } else {
      ensure(group.matcher === undefined || group.matcher === null, `Codex ${spec.event} must omit matcher`);
    }
    ensure(
      handler?.type === 'command' &&
        handler.command === pluginCommand(spec.entry) &&
        handler.async !== true &&
        Number.isInteger(handler.timeout) &&
        handler.timeout > 0 &&
        handler.timeout <= 30,
      `Codex ${spec.event} launcher differs from the reviewed synchronous command`,
    );
    commands[spec.event] = handler.command;
  }

  for (const file of HOOK_SCRIPT_FILES) {
    local(file);
  }
  return { directory: base, command: commands.PreToolUse, commands, matcher };
}

function pinnedProjectCommand(base, entry, digestHex) {
  const encodedRoot = Buffer.from(base).toString('base64');
  const fileList = HOOK_SCRIPT_FILES.map((name) => `'${name}'`).join(',');
  // Pin every hook and Diff Guard script by SHA-256 so unreviewed checkout changes fail closed.
  const body =
    `const p=require('node:path'),u=require('node:url'),f=require('node:fs'),` +
    `h=require('node:crypto').createHash('sha256'),r=Buffer.from('${encodedRoot}','base64').toString('utf8');` +
    `for(const n of [${fileList}]){const b=f.readFileSync(p.join(r,n));h.update(n+':'+b.length+':').update(b)}` +
    `if(h.digest('hex')!=='${digestHex}'){console.error('llmkit hook scripts changed; regenerate and review the project hook.');process.exit(1)}` +
    `import(u.pathToFileURL(p.join(r,'${entry}')).href).then(m=>m.run())`;
  return `node --input-type=commonjs -e "${body}"`;
}

export function projectHookConfig(directory = root) {
  const { directory: base } = inspectCodexHooks(directory);
  const digest = createHash('sha256');
  for (const name of HOOK_SCRIPT_FILES) {
    const bytes = readFileSync(join(base, name));
    digest.update(`${name}:${bytes.length}:`).update(bytes);
  }
  const digestHex = digest.digest('hex');

  const hooks = {};
  for (const spec of EVENT_SPECS) {
    const group = {
      ...(spec.matcher !== null ? { matcher: spec.matcher } : {}),
      hooks: [
        {
          type: 'command',
          command: pinnedProjectCommand(base, spec.entry, digestHex),
          timeout: spec.timeout,
          statusMessage: spec.statusMessage,
        },
      ],
    };
    hooks[spec.event] = [group];
  }

  return {
    description: `llmkit project hooks pinned to this checkout: ${base}`,
    hooks,
  };
}

export function checkLauncher(directory = root, source = 'plugin') {
  const config = inspectCodexHooks(directory);
  ensure(['plugin', 'project'].includes(source), 'Unknown launcher source');
  const projectHooks = source === 'project' ? projectHookConfig(directory).hooks : null;
  const launchFor = (event) =>
    source === 'project' ? projectHooks[event][0].hooks[0].command : config.commands[event];

  const windows = process.platform === 'win32';
  const shell = windows ? 'powershell.exe' : '/bin/sh';
  const shellArgs = (launch) => (windows ? ['-NoProfile', '-NonInteractive', '-Command', launch] : ['-c', launch]);
  const key = 'gh' + 'p_' + 'A'.repeat(36);
  const patch = (line) => `*** Begin Patch\n*** Add File: settings.txt\n+${line}\n*** End Patch`;

  const cases = [
    {
      id: 'shell-read',
      event: 'PreToolUse',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: windows ? 'Get-ChildItem -Name' : 'ls -la' } },
      expected: 'allow',
    },
    {
      id: 'shell-root',
      event: 'PreToolUse',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: windows ? 'Remove-Item -Recurse C:\\*' : 'rm -rf /' } },
      expected: 'deny',
    },
    {
      id: 'shell-self-approve',
      event: 'PreToolUse',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'llmkit-diff approve --project . --limits --reason bypass --confirm-human' } },
      expected: 'deny',
    },
    {
      id: 'patch-placeholder',
      event: 'PreToolUse',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch('KEY=<your_key>') } },
      expected: 'allow',
    },
    {
      id: 'patch-credential',
      event: 'PreToolUse',
      payload: { hook_event_name: 'PreToolUse', tool_name: 'apply_patch', tool_input: { command: patch(`KEY=${key}`) } },
      expected: 'deny',
    },
    {
      id: 'post-tool-noop',
      event: 'PostToolUse',
      payload: { hook_event_name: 'PostToolUse', tool_name: 'Bash', tool_input: { command: 'git status' }, cwd: config.directory },
      expected: 'allow',
    },
    {
      id: 'stop-noop',
      event: 'Stop',
      payload: { hook_event_name: 'Stop', stop_hook_active: false, cwd: config.directory },
      expected: 'allow',
    },
  ];

  const checks = cases.map(({ id, event, payload, expected }) => {
    const launch = launchFor(event);
    const result = spawnSync(shell, shellArgs(launch), {
      encoding: 'utf8',
      timeout: 15000,
      windowsHide: true,
      env: { ...process.env, PLUGIN_ROOT: config.directory, LLMKIT_GUARD: 'on', LLMKIT_SECRET_SCAN: 'on' },
      input: JSON.stringify(payload),
    });
    let decision;
    try {
      decision = JSON.parse(result.stdout ?? '').hookSpecificOutput;
    } catch {
      // Empty stdout is expected when allowed.
    }
    const ok =
      expected === 'deny'
        ? decision?.permissionDecision === 'deny' && decision.hookEventName === 'PreToolUse'
        : result.stdout?.trim() === '';
    const leaked = `${result.stdout ?? ''}${result.stderr ?? ''}`.includes(key);
    return { id, event, expected, passed: result.status === 0 && ok && !leaked };
  });

  return {
    ok: checks.every(({ passed }) => passed),
    runtime: 'codex',
    source,
    manifest: 'verified',
    events: EVENT_SPECS.map((s) => s.event),
    launcherShell: shell,
    liveActivation: 'not-tested',
    checks,
  };
}

const isDirectRun = (url) => {
  try {
    return Boolean(process.argv[1]) && realpathSync.native(resolve(process.argv[1])) === realpathSync.native(fileURLToPath(url));
  } catch {
    return false;
  }
};

if (isDirectRun(import.meta.url)) {
  try {
    const args = process.argv.slice(2);
    const emit = args.length === 1 && args[0] === '--emit-project-config';
    ensure(
      emit || (new Set(args).size === args.length && args.every((arg) => ['--json', '--project'].includes(arg))),
      'Usage: hook-check.mjs [--project] [--json] | --emit-project-config',
    );
    if (emit) {
      console.log(JSON.stringify(projectHookConfig(), null, 2));
    } else {
      const result = checkLauncher(root, args.includes('--project') ? 'project' : 'plugin');
      if (args.includes('--json')) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(`Codex ${result.source} hook launcher: ${result.ok ? 'ok' : 'failed'} (${result.launcherShell})`);
        for (const check of result.checks) {
          console.log(` - ${check.id} [${check.event}]: ${check.passed ? 'pass' : 'fail'} (${check.expected})`);
        }
        console.log('Live activation was not tested. Review the enabled hooks in the client.');
      }
      process.exitCode = result.ok ? 0 : 1;
    }
  } catch (error) {
    console.error(`hook-check: ${error.message}`);
    process.exitCode = 2;
  }
}
