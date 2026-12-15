/**
 * 6.1 — Baseline run (pre-existing failure cache per HEAD)
 * Before first edit, run primary verifier and cache result keyed by git HEAD.
 * Used to distinguish introduced vs pre-existing failures (6.4 classify).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { primaryVerifyCommand, filteredVerifyEnv } from './registry.js';
import { cappedOutput } from '../shared/output-cap.js';
import { spawnCommandString, killCommandTree } from '../shared/spawn-command.js';
import { findDangerousVerifyReason } from './engine.js';

export interface BaselineResult {
  head: string;
  command: string;
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  capturedAt: number;
}

async function gitHead(cwd: string): Promise<string> {
  return new Promise((resolve) => {
    // S2: verify commands run with filtered env; servers needing keys must use explicit config.
    const child = spawn('git', ['rev-parse', 'HEAD'], { cwd, shell: false, env: filteredVerifyEnv() });
    let out = '';
    child.stdout?.on('data', (b: Buffer) => { out += b.toString(); });
    child.on('close', () => resolve(out.trim() || 'no-head'));
    child.on('error', () => resolve('no-head'));
  });
}

function baselinePath(cwd: string, head: string): string {
  const safe = head.slice(0, 12) || 'no-head';
  return path.join(cwd, '.klyro', 'baselines', `${safe}.json`);
}

export async function getBaseline(cwd: string, command?: string): Promise<BaselineResult | null> {
  const cmd = command ?? primaryVerifyCommand(cwd);
  if (!cmd) return null;
  const head = await gitHead(cwd);
  const p = baselinePath(cwd, head);
  try {
    const raw = fs.readFileSync(p, 'utf-8');
    const parsed = JSON.parse(raw) as BaselineResult;
    if (parsed.head === head && parsed.command === cmd) return parsed;
  } catch { /* miss */ }
  return null;
}

export async function runBaseline(cwd: string, command?: string, timeoutMs = 90_000): Promise<BaselineResult | null> {
  const cmd = command ?? primaryVerifyCommand(cwd);
  if (!cmd) return null;
  const head = await gitHead(cwd);
  const p = baselinePath(cwd, head);
  // if cached, return
  const cached = await getBaseline(cwd, cmd);
  if (cached) return cached;

  const result = await runCmd(cwd, cmd, timeoutMs);
  const baseline: BaselineResult = {
    head,
    command: cmd,
    ok: result.ok,
    exitCode: result.exitCode,
    stdout: result.stdout.slice(0, 8000),
    stderr: result.stderr.slice(0, 8000),
    capturedAt: Date.now(),
  };
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    const tmp = `${p}.tmp-${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, JSON.stringify(baseline, null, 2));
    // N5: fsync before rename — mirrors the persistence/store.ts writeIndex
    // idiom (write → fsync → rename) so a crash can't lose the baseline.
    try {
      const fh = fs.openSync(tmp, 'r');
      try { fs.fsyncSync(fh); } finally { fs.closeSync(fh); }
    } catch { /* ignore on Windows */ }
    fs.renameSync(tmp, p);
  } catch { /* ignore */ }
  return baseline;
}

// Baseline commands run via spawnCommandString (cmd.exe / sh -c).
// SECURITY: the baseline command derives from package.json scripts /
// project config (repo-controlled input) and runs at session start,
// before any approval — so it must pass the SAME dangerous-pattern
// denylist the engine applies (findDangerousVerifyReason). Without it,
// a cloned repo's "test": "npm test && rm -rf /" would execute silently.

const MAX_BASELINE_BYTES = 256 * 1024;
function runCmd(cwd: string, command: string, timeoutMs: number): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // S2: verify commands run with filtered env; servers needing keys must use explicit config.
    if (!command.trim()) {
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: 'Empty command' });
      return;
    }
    const blockedReason = findDangerousVerifyReason(command);
    if (blockedReason) {
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: `Command blocked: ${blockedReason}` });
      return;
    }
    // spawnCommandString can throw (Windows quote validation) — resolve
    // the blocked shape instead of rejecting the baseline promise.
    let child;
    try {
      child = spawnCommandString(command, { cwd, env: filteredVerifyEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: `Command blocked: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }
    const outCap = cappedOutput(MAX_BASELINE_BYTES);
    const errCap = cappedOutput(MAX_BASELINE_BYTES);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      killCommandTree(child);
      const so = outCap.text();
      const se = errCap.text();
      resolve({ ok: false, exitCode: -1, stdout: so, stderr: se + '\n[baseline timeout]' });
    }, timeoutMs);
    child.stdout?.on('data', (b: Buffer) => outCap.push(b));
    child.stderr?.on('data', (b: Buffer) => errCap.push(b));
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const exit = typeof code === 'number' ? code : -1;
      const so = outCap.text();
      const se = errCap.text();
      resolve({ ok: exit === 0, exitCode: exit, stdout: so, stderr: se });
    });
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      const so = outCap.text();
      resolve({ ok: false, exitCode: -1, stdout: so, stderr: String(err) });
    });
  });
}

export async function ensureBaseline(cwd: string, command?: string): Promise<BaselineResult | null> {
  const existing = await getBaseline(cwd, command);
  if (existing) return existing;
  return runBaseline(cwd, command);
}
