/**
 * G2 — Worker entry point for subprocess isolation.
 *
 * When the OS sandbox (bwrap) is unavailable (Windows, no-bwrap Linux),
 * shell_exec routes its command through this worker so a crash/OOM in the
 * child cannot take down the parent harness.
 *
 * Protocol: single JSON arg on argv[2] -> single JSON line on stdout.
 * Input:  { cmd: string; args: string[]; cwd: string; env?: Record<string,string> }
 * Output: { status: number|null; signal: string|null; stdout: string; stderr: string }
 */

import { spawnSync } from 'node:child_process';
import { filteredEnv } from './shell-exec.js';
import { joinWinArgv } from '../../shared/spawn-command.js';

function main(): void {
  const raw = process.argv[2];
  if (!raw) {
    process.stderr.write('worker-entry: missing payload\n');
    process.exit(2);
  }
  let payload: { cmd: string; args: string[]; cwd: string; env?: Record<string, string> };
  try {
    payload = JSON.parse(raw);
  } catch (e) {
    process.stderr.write(`worker-entry: bad JSON: ${e}\n`);
    process.exit(2);
  }
  const { cmd, args, cwd, env } = payload;
  // Windows .cmd shims (npm/npx/…) can't exec directly — route through
  // cmd /c like spawnArgv does. Join with the SHARED quoteWinArg quoting
  // (metachar-neutralizing, trailing-backslash safe) and pass the joined
  // string directly — never round-trip it through splitCommand, which
  // re-parses `\"` at end-of-arg and merges trailing args.
  // joinWinArgv THROWS on an arg containing '"' — previously that crashed
  // the worker with no JSON line on stdout. Emit a structured error
  // instead so the parent always gets a parseable result.
  const isWinShim = process.platform === 'win32' && ['npm', 'npx', 'pnpm', 'yarn', 'corepack'].includes(cmd.split(/[\\/]/).pop()!.toLowerCase().replace(/\.(cmd|bat|exe)$/, ''));
  let child;
  try {
    child = isWinShim
      ? spawnSync('cmd.exe', ['/d', '/s', '/c', joinWinArgv([cmd, ...args])], {
          cwd,
          env: filteredEnv(env),
          shell: false,
          windowsHide: true,
          encoding: 'buffer',
        })
      : spawnSync(cmd, args, {
          cwd,
          env: filteredEnv(env),
          shell: false,
          windowsHide: true,
          encoding: 'buffer',
        });
  } catch (err) {
    process.stdout.write(JSON.stringify({
      status: null,
      signal: null,
      stdout: '',
      stderr: Buffer.from(`worker-entry: spawn failed: ${err instanceof Error ? err.message : String(err)}`).toString('base64'),
    }));
    return;
  }
  const out = {
    status: child.status,
    signal: child.signal,
    stdout: child.stdout ? Buffer.from(child.stdout).toString('base64') : '',
    stderr: child.stderr ? Buffer.from(child.stderr).toString('base64') : '',
  };
  process.stdout.write(JSON.stringify(out));
}

main();