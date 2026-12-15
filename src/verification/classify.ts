/**
 * 6.4 — Repair classifier + context gather + guard
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { filteredVerifyEnv } from './registry.js';
import { spawnCommandString, killCommandTree } from '../shared/spawn-command.js';
import { cappedOutput } from '../shared/output-cap.js';
import type { Failure, FailureType } from './detect.js';
import { detect } from './detect.js';
import type { BaselineResult } from './baseline.js';
import { findDangerousVerifyReason } from './engine.js';

export type FailureClass = 'introduced' | 'pre_existing' | 'flaky' | 'env';

interface FailureSignature {
  type: FailureType;
  files: Set<string>;
  exit: number;
}

function signatureOf(failure: Failure | undefined, fallbackExit: number): FailureSignature {
  return {
    type: failure?.type ?? 'unknown',
    files: new Set((failure?.files ?? []).map((f) => f.path).filter(Boolean)),
    exit: failure?.exitCode ?? fallbackExit,
  };
}

export function classifyFailure(
  current: { failure?: Failure; stdout: string; stderr: string },
  baseline: BaselineResult | null,
  flakyRerunOk?: boolean
): FailureClass {
  const combined = (current.stderr + '\n' + current.stdout).toLowerCase();
  // env: missing binary, network, permission, no such file, EACCES etc
  if (/enoent|command not found|no such file|network|econn|etimedout|eacces|permission denied|environment variable/.test(combined) && /error/i.test(combined)) {
    // only if not a real test failure but env
    if (!current.failure || current.failure.type === 'unknown') return 'env';
    // even test failures can be env if message hints
    if (/enoent|not found/.test(combined)) return 'env';
  }
  if (flakyRerunOk) return 'flaky';
  if (baseline && !baseline.ok) {
    // Structured signature compare (no substring matching): pre-existing
    // iff same failure type AND file-set overlap is non-empty (or same
    // exit + same type when both sides are fileless).
    const curSig = signatureOf(current.failure, -1);
    const baseFailure = detect(baseline.stdout, baseline.stderr, baseline.exitCode);
    const baseSig = signatureOf(baseFailure, baseline.exitCode);
    if (curSig.type !== 'unknown' && curSig.type === baseSig.type) {
      if (curSig.files.size > 0 && baseSig.files.size > 0) {
        for (const f of curSig.files) {
          if (baseSig.files.has(f)) return 'pre_existing';
        }
      } else if (curSig.files.size === 0 && baseSig.files.size === 0 && curSig.exit === baseSig.exit) {
        return 'pre_existing';
      }
    }
  }
  return 'introduced';
}

// Commands run via spawnCommandString (cmd.exe / sh -c).

export async function rerunOnce(cwd: string, command: string, timeoutMs = 45_000): Promise<boolean> {
  return new Promise((resolve) => {
    if (!command.trim()) { resolve(false); return; }
    // Same denylist as engine/baseline: rerunOnce re-executes the verify
    // command (config/repo-derived), so it must be gated before spawn.
    if (findDangerousVerifyReason(command)) { resolve(false); return; }
    let child;
    try {
      child = spawnCommandString(command, { cwd, env: filteredVerifyEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch { resolve(false); return; }
    let done = false;
    const t = setTimeout(() => { if (!done) { done = true; killCommandTree(child); resolve(false); } }, timeoutMs);
    child.on('close', (code) => { if (done) return; done = true; clearTimeout(t); resolve(code === 0); });
    child.on('error', () => { if (done) return; done = true; clearTimeout(t); resolve(false); });
  });
}

export interface RepairContext {
  failingTests: { file: string; content: string }[];
  hunks: string;
  blame: string;
}

export async function gatherRepairContext(cwd: string, failure: Failure | undefined): Promise<RepairContext> {
  const failingTests: { file: string; content: string }[] = [];
  if (failure) {
    for (const f of failure.files.slice(0, 3)) {
      if (!f.path) continue;
      const full = path.join(cwd, f.path);
      try {
        const raw = fs.readFileSync(full, 'utf-8');
        const lines = raw.split('\n');
        const start = Math.max(0, (f.line ?? 1) - 20);
        const end = Math.min(lines.length, (f.line ?? 1) + 20);
        failingTests.push({ file: f.path, content: lines.slice(start, end).join('\n') });
      } catch { /* ignore */ }
    }
  }
  // hunks: git diff --stat + --unified=2 for changed files.
  // Cross-platform: NO `| head` — cmd.exe has no head; the byte cap in
  // execCapturePipe (64KiB + 4000-char slice) bounds the output instead.
  // NOTE: internally-authored, fixed git commands only — deliberately NOT
  // gated by findDangerousVerifyReason (no repo/model input reaches them);
  // the `;` separators (POSIX) / `&` (cmd) let the stat run even when the
  // diff itself fails. When both are empty AND stderr is empty we cannot
  // distinguish "clean tree" from "not a repo" — acceptable: the repair
  // prompt still carries the failing-test snippets above.
  const hunks = await execCapturePipe(
    cwd,
    process.platform === 'win32'
      ? 'git diff --stat 2>&1 & echo --- & git diff -U2 2>&1'
      : 'git diff --stat 2>&1; echo ---; git diff -U2 2>&1',
  );
  const blamePath = failure?.files[0]?.path;
  const blame = blamePath && /^[\w./-]+$/.test(blamePath) && !blamePath.includes('..')
    ? await execCaptureArgv(cwd, blamePath, ['--no-pager', 'blame', '--'])
    : '';
  return { failingTests, hunks, blame };
}

/**
 * Run a fixed, internally-authored git pipeline and capture bounded output
 * (byte cap here + 4000-char slice by the caller). No `head` pipe: the
 * command must work through cmd.exe on Windows too.
 */
const MAX_PIPE_BYTES = 64 * 1024;
const EXEC_PIPE_TIMEOUT_MS = 20_000;
function execCapturePipe(cwd: string, cmd: string): Promise<string> {
  return new Promise((resolve) => {
    if (!cmd.trim()) { resolve(''); return; }
    let child;
    try {
      child = spawnCommandString(cmd, { cwd, env: filteredVerifyEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch { resolve(''); return; }
    const sink = cappedOutput(MAX_PIPE_BYTES);
    let done = false;
    const finish = (): void => { if (!done) { done = true; resolve(sink.text().slice(0, 4000)); } };
    // The byte cap bounds memory, not time: a huge tree or a hung git
    // pager/extension would stall the repair loop forever. Wall-clock
    // kill, resolving with whatever was captured.
    const timer = setTimeout(() => { killCommandTree(child); finish(); }, EXEC_PIPE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', (b: Buffer) => sink.push(b));
    child.stderr?.on('data', (b: Buffer) => sink.push(b));
    child.on('close', () => { clearTimeout(timer); finish(); });
    child.on('error', () => { clearTimeout(timer); resolve(''); });
  });
}

/** `git blame` for one file — 20 output lines kept, byte-capped collection. */
const MAX_BLAME_BYTES = 16 * 1024;
function execCaptureArgv(cwd: string, file: string, args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn('git', [...args, file], { cwd, shell: false, env: filteredVerifyEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const sink = cappedOutput(MAX_BLAME_BYTES);
    let done = false;
    const finish = (): void => { if (!done) { done = true; resolve(sink.text().split('\n').slice(0, 20).join('\n')); } };
    // Same wall-clock bound as execCapturePipe: the repair loop must never
    // park on a hung git invocation.
    const timer = setTimeout(() => { killCommandTree(child); finish(); }, EXEC_PIPE_TIMEOUT_MS);
    timer.unref?.();
    child.stdout?.on('data', (b: Buffer) => sink.push(b));
    child.stderr?.on('data', (b: Buffer) => sink.push(b));
    child.on('close', () => { clearTimeout(timer); finish(); });
    child.on('error', () => { clearTimeout(timer); resolve(''); });
  });
}

// Guard: does diff touch assertions or add skips?
const ASSERT_RE = /(?:expect\s*\(|assert\.|assert\(|should\.|chai\.)/;
const SKIP_RE = /(?:\.skip\(|\.todo\(|xdescribe\(|xit\(|xtest\(|@pytest\.mark\.skip|pytest\.skip|:\s*skip\b)/i;

export function guardRepair(diff: string, _editedFiles: string[]): { blocked: boolean; reason?: string } {
  if (!diff) return { blocked: false };
  const addedLines = diff.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++'));
  const touchesAssert = addedLines.some((l) => ASSERT_RE.test(l));
  const addsSkip = addedLines.some((l) => SKIP_RE.test(l));
  if (touchesAssert && addedLines.length < 20) {
    // touching assertions in a small diff likely means editing test expectations — require approval
    return { blocked: true, reason: 'repair touches test assertions — requires explicit approval (edit expectations directly is discouraged)' };
  }
  if (addsSkip) {
    return { blocked: true, reason: 'repair adds skip/todo — requires explicit approval (skipping tests is not a fix)' };
  }
  return { blocked: false };
}
