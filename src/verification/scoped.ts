/**
 * 6.3 — Scoped runs & sanity checks
 * Edited files → related tests (name match), scoped verify command, syntax + import checks.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { filteredVerifyEnv } from './registry.js';
import { spawnCommandString, spawnArgv, killCommandTree } from '../shared/spawn-command.js';
import { cappedOutput } from '../shared/output-cap.js';
import { findDangerousVerifyReason } from './engine.js';

export function findRelatedTests(cwd: string, editedFiles: string[]): string[] {
  if (editedFiles.length === 0) return [];
  const allTests: string[] = [];
  // collect candidate test files via simple walk (respect .gitignore minimally)
  function walk(dir: string, depth = 0): void {
    if (depth > 6) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === 'dist' || e.name === '.klyro') continue;
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p, depth + 1);
      else if (e.isFile() && /(?:\.test\.|\.spec\.|__tests__|test_)/.test(p)) allTests.push(p);
    }
  }
  walk(cwd);

  const related = new Set<string>();
  for (const edited of editedFiles) {
    const base = path.basename(edited, path.extname(edited)); // foo.ts -> foo
    const dir = path.dirname(edited);
    for (const t of allTests) {
      const tb = path.basename(t);
      const stripped = path.basename(t, path.extname(t)).replace(/\.test|\.spec|test_/g, '');
      // name match: foo.ts -> foo.test.ts, test_foo.py, foo_spec.ts, etc.
      // Substring arms need a substantive core (>=4 chars): without the
      // floor, `a.ts` matches nearly every test basename globally, and
      // `catalog.ts` matches unrelated `cat.test.ts`. Exact stem equality
      // always counts (covers single-char stems like `a.ts` -> `a.test.ts`).
      if (stripped === base ||
          (base.length >= 4 && tb.includes(base)) ||
          (stripped.length >= 4 && base.includes(stripped))) {
        related.add(path.relative(cwd, t));
      }
      // same-directory similarity (not a raw string prefix: `/repo/foo2/…`
      // must not match edited dir `/repo/foo`). The 4-char slice needs a
      // real core name behind it, same floor as above.
      const rel = path.relative(dir, t);
      const inDir = rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
      if (inDir && base.length >= 4 && tb.toLowerCase().includes(base.slice(0, 4).toLowerCase())) {
        related.add(path.relative(cwd, t));
      }
    }
  }
  return [...related];
}

// Scoped commands run through a real shell now (cmd.exe / sh -c), so the
// bare-quote set is NOT enough: on Windows cmd, %VAR% expands EVEN inside
// double quotes, and !VAR! does delayed expansion. Reject %, ^, ! too —
// a crafted filename like %COMSPEC%_evil.test.ts must never interpolate.
const UNSAFE_SCOPED_RE = /["$`;&|()%\^!]/;

function isSafeScopedPath(cwd: string, f: string): boolean {
  if (UNSAFE_SCOPED_RE.test(f)) return false;
  // Whitespace: paths are interpolated inside double quotes for npm/pytest
  // (safe), but the go-test branch derives ./<dir> tokens — unquoted there,
  // a space would split one package dir into two args. Reject whitespace
  // outright; callers fall back to the full suite.
  if (/\s/.test(f)) return false;
  if (f.includes('\n') || f.includes('\r') || f.includes('\0')) return false;
  const rel = path.relative(path.resolve(cwd), path.resolve(cwd, f));
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  return true;
}

export function buildScopedCommand(cwd: string, baseCommand: string, relatedTests: string[]): string | null {
  if (relatedTests.length === 0) return null;
  if (relatedTests.length > 10) return null; // too many → full suite
  // Validate every test path: must stay within cwd and contain no shell
  // metacharacters. Drop offenders; if none survive, return null (caller
  // falls back to the full suite — never interpolate untrusted paths).
  const safe = relatedTests.filter((f) => isSafeScopedPath(cwd, f));
  if (safe.length === 0) return null;
  // npm test heuristic: npm test -- <files> or vitest/jest file list
  if (baseCommand.includes('npm test') || baseCommand.includes('pnpm test') || baseCommand.includes('yarn test') || baseCommand.includes('bun test')) {
    return `${baseCommand} -- ${safe.map((f) => `"${f}"`).join(' ')}`;
  }
  if (baseCommand.includes('pytest')) {
    return `pytest ${safe.map((f) => `"${f}"`).join(' ')}`;
  }
  if (baseCommand.includes('cargo test')) {
    // Cargo keeps the full suite: `cargo test` selects by test-target name
    // (`--test <name>`), lib/bin unit-test filters, or `-- <filter>` args —
    // none of which map 1:1 onto file paths. Interpolating a file path as a
    // filter would silently run the WRONG subset (substring match against
    // test names), so fall back to the full suite rather than lie about
    // coverage. (Checked before the `go test` branch: "cargo test" contains
    // the substring "go test".)
    return null;
  }
  // NOTE: `baseCommand.includes('go test')` must stay AFTER the cargo branch
  // above — "cargo test" contains "go test" as a substring.
  if (baseCommand.includes('go test')) {
    // Go has no file-scoped test selection: `go test` takes package
    // patterns, not file paths (passing `foo_test.go` directly errors with
    // "no Go files in ..."). Derive `go test ./<pkgdirs...>` from the
    // directories of the related test files instead: dedupe, cap 10, and
    // reuse the same containment-validated `safe` list as every other
    // branch (untrusted paths never reach the shell).
    const dirs: string[] = [];
    const seen = new Set<string>();
    for (const f of safe) {
      const d = path.dirname(f);
      // isSafeScopedPath already rejects whitespace, so the derived
      // ./<dir> token is a single shell word; quote it anyway (defence
      // in depth) so a future validator change can't reintroduce splits.
      const rawPkg = d === '.' ? '.' : `./${d.split(path.sep).join('/')}`;
      const pkg = `"${rawPkg}"`;
      if (!seen.has(pkg)) { seen.add(pkg); dirs.push(pkg); }
      if (dirs.length >= 10) break;
    }
    if (dirs.length === 0) return null;
    // Preserve a './...'-style base by replacing it; otherwise append.
    if (baseCommand.includes('./...')) {
      return baseCommand.replace('./...', dirs.join(' '));
    }
    return `${baseCommand} ${dirs.join(' ')}`;
  }
  return null;
}

// Scoped verify commands run via spawnCommandString.

const MAX_SCOPED_BYTES = 256 * 1024;
export async function runScopedVerify(cwd: string, command: string, timeoutMs = 45_000): Promise<{ ok: boolean; exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    // S2: verify commands run with filtered env; servers needing keys must use explicit config.
    if (!command.trim()) {
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: 'Empty command' });
      return;
    }
    // Same denylist as engine/baseline: the scoped command is derived
    // from the repo's verify config + interpolated paths — gate it.
    const blockedReason = findDangerousVerifyReason(command);
    if (blockedReason) {
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: `Command blocked: ${blockedReason}` });
      return;
    }
    let child;
    try {
      child = spawnCommandString(command, { cwd, env: filteredVerifyEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (err) {
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: String(err instanceof Error ? err.message : err) });
      return;
    }
    const outCap = cappedOutput(MAX_SCOPED_BYTES);
    const errCap = cappedOutput(MAX_SCOPED_BYTES);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      killCommandTree(child);
      const so = outCap.text();
      const se = errCap.text();
      resolve({ ok: false, exitCode: -1, stdout: so, stderr: se + '\n[scoped timeout]' });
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

/** Quick syntax check: try to parse file with node --check or tsc snippet */
export async function syntaxCheck(cwd: string, file: string): Promise<{ ok: boolean; error?: string }> {
  const full = path.join(cwd, file);
  const ext = path.extname(file);
  if (ext === '.ts' || ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    // Use tsc transpileModule if available, else node --check for js
    try {
      // Existence/readability probe — the tsc/node check below reports
      // real diagnostics; a missing file fails there, not here.
      fs.readFileSync(full, 'utf-8');
      // minimal check: try to parse via new Function (for js) or just check no obvious syntax error via tsc
      // For now, use tsc --noEmit --skipLibCheck on single file quickly
      if (ext === '.ts') {
        const ok = await new Promise<boolean>((resolve) => {
          // S2: verify commands run with filtered env; servers needing keys must use explicit config.
          // spawnArgv THROWS on Windows when a path arg contains '"' —
          // resolve(false) instead of rejecting the whole syntaxCheck.
          let child;
          try {
            child = spawnArgv(['npx', 'tsc', '--noEmit', '--skipLibCheck', full], { cwd, env: filteredVerifyEnv() });
          } catch { resolve(false); return; }
          let done = false;
          const t = setTimeout(() => { if (!done) { done = true; killCommandTree(child); resolve(false); } }, 10_000);
          child.on('close', (code) => { if (done) return; done = true; clearTimeout(t); resolve(code === 0); });
          child.on('error', () => { if (done) return; done = true; clearTimeout(t); resolve(false); });
        });
        if (!ok) return { ok: false, error: `syntax error in ${file} (tsc)` };
        return { ok: true };
      }
      const ok2 = await new Promise<boolean>((resolve) => {
        // S2: verify commands run with filtered env; servers needing keys must use explicit config.
        const child = spawn(process.execPath, ['--check', full], { cwd, shell: false, env: filteredVerifyEnv() });
        let done = false;
        const t = setTimeout(() => { if (!done) { done = true; killCommandTree(child); resolve(false); } }, 5000);
        child.on('close', (code) => { if (done) return; done = true; clearTimeout(t); resolve(code === 0); });
        child.on('error', () => { if (done) return; done = true; clearTimeout(t); resolve(false); });
      });
      if (!ok2) return { ok: false, error: `syntax error in ${file} (node --check)` };
      return { ok: true };
    } catch (e) {
      return { ok: false, error: String(e) };
    }
  }
  if (ext === '.py') {
    let spawnFailed = false;
    const ok = await new Promise<boolean>((resolve) => {
      // S2: verify commands run with filtered env; servers needing keys must use explicit config.
      const child = spawn('python', ['-m', 'py_compile', full], { cwd, shell: false, env: filteredVerifyEnv() });
      let done = false;
      const t = setTimeout(() => { if (!done) { done = true; killCommandTree(child); resolve(false); } }, 5000);
      child.on('close', (code) => { if (done) return; done = true; clearTimeout(t); resolve(code === 0); });
      // A missing interpreter must not read as "syntax OK" — that false
      // negative lets broken files pass scoped verification.
      child.on('error', () => { if (done) return; done = true; clearTimeout(t); spawnFailed = true; resolve(false); });
    });
    if (!ok) return { ok: false, error: spawnFailed ? `python unavailable for py_compile (${file})` : `syntax error in ${file} (py_compile)` };
  }
  return { ok: true };
}

/** Import-path existence check (TS/JS): read file, extract imports, verify targets exist */
export function checkImports(cwd: string, file: string): { ok: boolean; missing: string[] } {
  const full = path.join(cwd, file);
  const ext = path.extname(file);
  if (!['.ts', '.js', '.tsx', '.jsx', '.mjs', '.cjs'].includes(ext)) return { ok: true, missing: [] };
  let content = '';
  try { content = fs.readFileSync(full, 'utf-8'); } catch { return { ok: true, missing: [] }; }
  const importRe = /(?:import\s+.*?from\s+['"](.+?)['"]|require\(['"](.+?)['"]\))/g;
  const missing: string[] = [];
  let m: RegExpExecArray | null;
  while ((m = importRe.exec(content))) {
    const spec = m[1] ?? m[2];
    if (!spec || !spec.startsWith('.')) continue; // only relative imports
    const target = path.resolve(path.dirname(full), spec);
    const candidates = [target, `${target}.ts`, `${target}.js`, `${target}/index.ts`, `${target}/index.js`, `${target}.tsx`];
    const exists = candidates.some((p) => fs.existsSync(p));
    if (!exists) missing.push(spec);
  }
  return { ok: missing.length === 0, missing };
}
