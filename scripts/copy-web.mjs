#!/usr/bin/env node
/**
 * Copy the built web UI (web/ tree) into dist/web/ so the packaged install
 * carries it next to the compiled server (dist/web/server.js serves
 * dist/web/index.html first — see defaultWebRoot in src/web/server.ts).
 * Recursive copy (nested asset dirs/fonts survive), dest wiped first so
 * stale hashed bundles never linger. Fails the build when the source UI
 * is missing — a silent warning previously shipped broken packages.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const srcDir = path.join(root, 'web');
const srcIndex = path.join(srcDir, 'index.html');
const destDir = path.join(root, 'dist', 'web');

if (!fs.existsSync(srcIndex)) {
  process.stderr.write(`error: web UI not found at ${srcIndex} — run npm run build:web first\n`);
  process.exit(1);
}

try {
  // Wipe destination (except the compiled server files tsc just emitted
  // into dist/web/: server.js / server.d.ts must survive).
  fs.mkdirSync(destDir, {recursive: true});
  for (const entry of fs.readdirSync(destDir)) {
    if (entry === 'server.js' || entry === 'server.d.ts' || entry === 'server.js.map' || entry === 'server.d.ts.map') continue;
    fs.rmSync(path.join(destDir, entry), {recursive: true, force: true});
  }
  // Recursive copy of the whole web/ tree (index.html + assets/**).
  fs.cpSync(srcDir, destDir, {recursive: true, force: true});
  process.stdout.write(`copied web/ -> dist/web/\n`);
} catch (err) {
  process.stderr.write(`error: could not copy web UI into dist/: ${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}
