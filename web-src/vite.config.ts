import {defineConfig} from 'vite';
import react from '@vitejs/plugin-react';
import {dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

// ESM-safe __dirname (package.json is type:module; Vite currently shims
// __dirname in configs, but a loader that preserves ESM would throw).
const here = dirname(fileURLToPath(import.meta.url));

// Klyro Web UI — Astryx (React) build. Output lands in web/ so the existing
// server (webRoot/index.html) serves it unchanged. Dev: `npm run web:dev`
// proxies /api to a separately running `klyro web` server.
export default defineConfig({
  plugins: [react()],
  root: here,
  base: '/',
  build: {
    outDir: resolve(here, '..', 'web'),
    // Clean stale hashed bundles on every build — otherwise old JS piles
    // up and browsers/caches can keep serving an outdated UI.
    emptyOutDir: true,
    sourcemap: false,
    assetsDir: 'assets',
    rollupOptions: {
      input: resolve(here, 'index.html'),
    },
  },
  server: {
    port: 5174,
    proxy: {
      '/api': {
        target: process.env.KLYRO_WEB_URL ?? 'http://127.0.0.1:3456',
        changeOrigin: true,
      },
    },
  },
});
