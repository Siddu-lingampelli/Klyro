/**
 * Cross-platform command spawning — the single place that knows how to run
 * a user/model-supplied command string on Windows AND POSIX.
 *
 * Why this exists (root cause of a whole class of failures):
 *  - `spawn(argv[0], argv, {shell:false})` cannot run `npm`/`npx`/`pnpm`/
 *    `yarn` on Windows (they are `.cmd` shims — CreateProcess can't exec
 *    them directly: ENOENT / EINVAL).
 *  - It cannot run shell builtins (`echo`, `cd`, `exit /b 3`) at all.
 *  - Naive argv splitting butchers quoted args (`node -e "...code..."`,
 *    paths with spaces like `C:\Program Files\nodejs\node.exe`).
 *
 * Strategy (matches how Claude Code / opencode behave):
 *  - Windows: run through `cmd.exe /d /s /c "<command>"`. cmd resolves
 *    `.cmd`/`.bat` shims and builtins. The command runs with the filtered
 *    env the caller passes, cwd contained by the caller, and the same
 *    dangerous-pattern denylist applied BEFORE spawn by callers.
 *  - POSIX: run through `/bin/sh -c "<command>"` (or $SHELL when set) —
 *    full shell semantics (pipes, redirects, quotes) like a real terminal.
 *    Detached by default so timeout can kill the whole process GROUP.
 *
 * This module only spawns; it never decides policy. Callers keep their
 * denylists, env filters, and cwd containment.
 */

import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';

export interface CommandSpawnOptions extends Omit<SpawnOptions, 'shell'> {
  /** POSIX group kill on timeout needs detached=true (default true off-win32). */
  detachedGroup?: boolean;
}

function posixShell(): string {
  // Machine-run commands (verify/shell tools) must use a POSIX shell:
  // $SHELL may be fish/tcsh whose syntax differs ($(...) substitution,
  // ${VAR} expansion, && edge cases), silently breaking ordinary verify
  // commands. Always /bin/sh.
  return '/bin/sh';
}

/**
 * Spawn a command string with real shell semantics.
 *
 * Windows: `spawn(command, {shell:true})` — Node wraps it in
 * `cmd.exe /d /s /c` itself and handles quoting (including
 * `"C:\Program Files\...\node.exe"` paths). Hand-rolling
 * `spawn('cmd.exe', ['/d','/s','/c', cmd])` breaks: Node re-quotes
 * space-bearing argv when building the CreateProcess line, and cmd
 * then sees literal `\"...\"` and fails with "is not recognized".
 * POSIX: `<shell> -c <command>`, detached (own process group).
 *
 * Raw `command` runs through the shell — quoting, pipes, redirects,
 * `&&`, env vars, and `cd` all work as in a terminal. Callers gate
 * destructive patterns with their denylists BEFORE spawn.
 */
export function spawnCommandString(command: string, opts: CommandSpawnOptions = {}): ChildProcess {
  const { detachedGroup, signal, ...restSpawnOpts } = opts;
  // AbortSignal is handled here (wireAbortTreeKill → tree-kill) and must
  // NOT be passed through to Node's spawn: Node's built-in abort kills
  // only the leader and emits an 'error' (AbortError) that callers
  // listening for 'exit'/'close' can misread as a completed/failed
  // command instead of a user abort.
  const spawnOpts = restSpawnOpts;
  if (process.platform === 'win32') {
    // Node/cmd.exe quoting does not neutralize embedded double-quotes the
    // way quoteWinArg does for argv spawns: a `"` in a model-supplied
    // command string can break out of the single argument Node wraps
    // the command in, exposing &/| metacharacters to injection. Shell
    // commands legitimately quote args (`node -e "..."`), so we cannot
    // ban quotes outright — instead, run them through the same
    // validation: reject a quote that is followed (after optional
    // whitespace) by a cmd metacharacter outside quotes, which is the
    // breakout shape. Balanced legit quoting passes.
    assertWinCommandQuotesSafe(command);
    const child = spawn(command, [], {
      ...spawnOpts,
      shell: true,
      windowsHide: true,
    });
    // AbortSignal kills only the cmd.exe leader; grandchildren survive.
    // Wire abort → tree-kill so cancellation actually stops the work.
    wireAbortTreeKill(child, signal);
    return child;
  }
  const shell = posixShell();
  // Always detach on POSIX (own process group) so killCommandTree can
  // SIGKILL the whole tree. A supplied AbortSignal does NOT disable this:
  // wireAbortTreeKill routes abort → tree-kill (group-aware), whereas
  // Node's built-in abort would otherwise take only the leader.
  const child = spawn(shell, ['-c', command], {
    ...spawnOpts,
    shell: false,
    detached: detachedGroup ?? true,
  });
  wireAbortTreeKill(child, signal);
  return child;
}

/**
 * Reject the cmd.exe quote-BREAKOUT shape in a Windows shell command
 * string — narrowed to the actual injection form so legitimate shell
 * syntax keeps working:
 *  - A closing `"` GLUED to a metacharacter with NO whitespace between
 *    (`"x"&evil`, `"x"|evil`) — cmd/CRT parsing treats the glued segment
 *    as ending the quoted argument and the metachar as a separator.
 *    Whitespace before a metachar (`node "build.js" > out.txt`,
 *    `npm test "a.test.ts" | tee log`) is NORMAL shell syntax and passes.
 *  - UNBALANCED quotes at end-of-string: Node wraps the whole command in
 *    one quoted argument, so a dangling quote changes how cmd splits the
 *    line unpredictably.
 * Destructive CONTENT (rm -rf, curl|sh, …) remains the callers' denylist
 * job (findBlockedReason / findDangerousVerifyReason). Exported for tests.
 */
export function assertWinCommandQuotesSafe(command: string): void {
  // Newlines: cmd.exe has no defined behavior for a multi-line /c command —
  // it can split the line and execute the remainder as a second command.
  if (/[\r\n]/.test(command)) {
    throw new Error(
      'spawnCommandString: command contains a newline, which cmd.exe cannot ' +
      'parse safely — refusing to spawn. Join the command onto one line.',
    );
  }
  let inDouble = false;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    // Caret is cmd's escape character: `^&` becomes a literal `&` that a later
    // parse layer interprets as a separator — the classic smuggling pair with
    // delayed expansion. `!` is the delayed-expansion delimiter (`cmd /v:on`),
    // which expands `!VAR!` after quoting is decided. Neither has a reliable
    // escape outside batch context, so refuse them in interpolated commands.
    if (!inDouble && (c === '^' || c === '!')) {
      throw new Error(
        `spawnCommandString: command contains a ${c === '^' ? 'caret' : 'bang (!) — delayed-expansion'} ` +
        'character, which cmd.exe can reinterpret as a command separator or ' +
        'variable expansion — refusing to spawn. Remove it, or pass the value ' +
        'through an env var or file instead.',
      );
    }
    if (c !== '"') continue;
    if (!inDouble) {
      inDouble = true;
      continue;
    }
    inDouble = false;
    // Glued metacharacter directly after the closing quote (no space).
    const next = command[i + 1];
    if (next !== undefined && '&|<>'.includes(next)) {
      throw new Error(
        'spawnCommandString: command contains a quoted segment glued to a shell ' +
        'metacharacter ("…"& shape), which cmd.exe would treat as a command ' +
        'separator — refusing to spawn. Add a space before the operator, or ' +
        'reword the command without that quoting.',
      );
    }
  }
  if (inDouble) {
    throw new Error(
      'spawnCommandString: command has an unbalanced double-quote, which cmd.exe ' +
      'cannot parse safely — refusing to spawn. Balance the quotes in the command.',
    );
  }
}

/**
 * When `signal` aborts, tree-kill the child (Node's built-in abort only
 * kills the direct leader). No-op without a signal. The abort listener
 * is removed when the child exits so long-lived parents don't leak.
 */
function wireAbortTreeKill(child: ChildProcess, signal?: AbortSignal | null): void {
  if (!signal) return;
  const onAbort = (): void => killCommandTree(child);
  if (signal.aborted) {
    onAbort();
    return;
  }
  signal.addEventListener('abort', onAbort, {once: true});
  child.once('exit', () => signal.removeEventListener('abort', onAbort));
  child.once('error', () => signal.removeEventListener('abort', onAbort));
}

/**
 * Kill a spawned command's whole tree:
 *  - Windows: `taskkill /F /T /PID <pid>` (child.kill only takes cmd.exe).
 *  - POSIX: SIGKILL to the negative pid (process group), fallback direct.
 */
export async function killCommandTreeAsync(child: ChildProcess): Promise<void> {
  if (process.platform !== 'win32') {
    killCommandTree(child);
    return;
  }
  if (child.pid !== undefined) {
    await new Promise<void>((resolve) => {
      try {
        // Async so the event loop keeps breathing (SSE/API stay live)
        // while taskkill reaps the tree. Callers that must wait for the
        // tree to be dead await this; timeout paths fire-and-forget.
        const tk = spawn('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore' });
        const giveUp = setTimeout(() => {
          try { tk.kill('SIGKILL'); } catch { /* noop */ }
          resolve();
        }, 10_000);
        giveUp.unref?.();
        tk.on('close', () => { clearTimeout(giveUp); resolve(); });
        tk.on('error', () => { clearTimeout(giveUp); resolve(); });
      } catch { /* already gone */ resolve(); }
    });
  }
  try { child.kill('SIGKILL'); } catch { /* noop */ }
}

export function killCommandTree(child: ChildProcess): void {
  if (process.platform === 'win32') {
    if (child.pid !== undefined) {
      try {
        // Synchronous so the tree is actually dead before the caller
        // proceeds (async taskkill raced with temp-dir cleanup: EBUSY).
        spawnSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { windowsHide: true, stdio: 'ignore', timeout: 10_000 });
      } catch { /* already gone */ }
    }
    try { child.kill('SIGKILL'); } catch { /* noop */ }
    return;
  }
  try {
    if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL');
    else child.kill('SIGKILL');
  } catch {
    try { child.kill('SIGKILL'); } catch { /* already dead */ }
  }
}

/**
 * Split a command string into argv for the rare callers that must spawn
 * WITHOUT a shell (e.g. `git`, `npx tsc` probes built from arrays).
 * Keeps quoted segments intact (paths with spaces, `node -e "..."`).
 * On Windows, backslash is a path separator, NOT an escape — only `\"`
 * and `\\` inside double quotes are treated as escapes there.
 * Exported for tests.
 */
export function splitCommand(command: string): string[] {
  const result: string[] = [];
  let current = '';
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let hasCurrent = false;
  const isWin = process.platform === 'win32';

  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    if (escaped) {
      current += c;
      hasCurrent = true;
      escaped = false;
      continue;
    }
    if (c === '\\' && !inSingle) {
      // POSIX: backslash escapes the next char outside single quotes.
      // Windows: backslash is a path separator EXCEPT before a quote —
      // `\"` (even mid-path) is an escaped quote, and `\\` inside quotes
      // collapses. Must not swallow `C:\Program` into `C:Program`.
      if (!isWin) {
        escaped = true;
        continue;
      }
      const next = command[i + 1];
      if (inDouble && (next === '"' || next === '\\')) {
        escaped = true;
        continue;
      }
      if (!inDouble && next === '"') {
        escaped = true;
        continue;
      }
    }
    if (c === "'" && !inDouble) {
      inSingle = !inSingle;
      hasCurrent = true;
      continue;
    }
    if (c === '"' && !inSingle) {
      inDouble = !inDouble;
      hasCurrent = true;
      continue;
    }
    if ((c === ' ' || c === '\t') && !inSingle && !inDouble) {
      if (hasCurrent) {
        result.push(current);
        current = '';
        hasCurrent = false;
      }
      continue;
    }
    current += c;
    hasCurrent = true;
  }
  if (hasCurrent) result.push(current);
  return result;
}

/**
 * Spawn an argv array directly (no shell). Use for internally-built
 * commands (git, tsc probes). On Windows, `.cmd` shims (npm/npx/pnpm/
 * yarn) cannot be exec'd directly — wrap them in `cmd.exe /c` so PATH
 * resolution finds the shim. Everything else spawns as-is.
 */
export function spawnArgv(argv: string[], opts: CommandSpawnOptions = {}): ChildProcess {
  const { detachedGroup, signal, ...spawnOpts } = opts;
  // Honor detachedGroup like spawnCommandString: on POSIX the child must
  // lead its own process group so timeout/abort can SIGKILL the whole
  // tree (killCommandTree process.kill(-pid)). Without it the kill falls
  // back to the leader only and grandchildren orphan — holding stdio
  // pipes and the cwd (the EBUSY race). Default true off-win32.
  const detached = process.platform !== 'win32' ? (detachedGroup ?? true) : false;
  if (process.platform === 'win32' && argv.length > 0) {
    const base = argv[0]!.split(/[\\/]/).pop()!.toLowerCase();
    const shim = base.replace(/\.(cmd|bat|exe)$/, '');
    if (['npm', 'npx', 'pnpm', 'yarn', 'corepack'].includes(shim)) {
      // joinWinArgv THROWS on any arg containing '"' — that throw is
      // intentional (refuses to build an injectable command line) and
      // propagates to the caller as a spawn failure.
      const child = spawn('cmd.exe', ['/d', '/s', '/c', joinWinArgv(argv)], { ...spawnOpts, shell: false, windowsHide: true });
      wireAbortTreeKill(child, signal);
      return child;
    }
  }
  const child = spawn(argv[0]!, argv.slice(1), { ...spawnOpts, shell: false, windowsHide: true, detached });
  wireAbortTreeKill(child, signal);
  return child;
}

/**
 * Quote one Windows argv element for `cmd.exe /c "<joined line>"`.
 *
 * Routing rules (cmd.exe semantics, verified live):
 *  - `%%` collapsing exists ONLY in batch files — through interactive
 *    `cmd /c`, `%%` stays literal and `%VAR%` STILL expands. So we do
 *    NOT double `%` here: literal `%` is preserved 1:1 and %VAR% may
 *    expand (same accepted behavior as cross-spawn). The ONLY reliable
 *    defence against expansion is rejection — callers with untrusted
 *    paths use the `%`-rejecting validators (see verification/scoped).
 *  - `"` inside a quoted arg ESCAPES the quoting under `cmd /c` (cmd has
 *    no `\"` escape), so any arg containing a quote is REJECTED (throws)
 *    rather than emitted — emitting it would let `x" & evil & "y` break
 *    out and run arbitrary commands. Rejection happens here, at the one
 *    choke point every shim spawn flows through.
 *  - `& | < > ^` outside quotes would split/redirect the line — quote
 *    any arg containing them (inside quotes they are literal for the
 *    parsed target program; the outer `cmd /c "..."` quoting passes
 *    them through to the CRT parser).
 *  - Trailing backslashes must be doubled, or `\` escapes the closing
 *    quote.
 *  - Empty string → `""` (otherwise the element vanishes and all
 *    following args shift by one).
 * Exported for tests; worker-entry shares this via spawnArgv/joinWinArgv.
 */
export function quoteWinArg(arg: string): string {
  if (arg.includes('"')) {
    throw new Error(
      'quoteWinArg: argument contains an embedded double-quote, which cmd.exe /c ' +
      'cannot represent safely (a quote would close the quoting and expose ' +
      '&/| metacharacters). Refusing to build the command line — pass the ' +
      'value a different way (file, stdin, or env var).',
    );
  }
  if (arg === '') return '""';
  const needsQuote = /[\s&|<>^]/.test(arg);
  let a = arg;
  // Double trailing backslashes that would escape the closing quote.
  const trailing = /\\+$/.exec(a);
  if (trailing) {
    const n = trailing[0].length;
    a = a.slice(0, a.length - n) + '\\'.repeat(n * 2);
  }
  if (!needsQuote && !/\\$/.test(arg)) return a;
  return `"${a}"`;
}

/** Join argv (with the first element as the command) for `cmd.exe /c`. Exported for tests. */
export function joinWinArgv(argv: string[]): string {
  return argv.map(quoteWinArg).join(' ');
}
