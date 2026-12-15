/**
 * `klyro web` — serve the Astryx-designed browser chat UI.
 *
 * The built page lives in web/ (copied to dist/web/ on build so the
 * packaged install carries it). This command only boots the server and
 * prints the localhost URL; Ctrl+C shuts it down cleanly.
 */

import { startWebServer } from '../web/server.js';

export interface WebCliOptions {
  port?: number;
  cwd?: string;
  /** Pin a specific per-boot token; omit to generate one (default). */
  token?: string;
}

export async function runWeb(opts: WebCliOptions = {}): Promise<number> {
  const cwd = opts.cwd ?? process.cwd();
  let handle;
  try {
    handle = await startWebServer({ cwd, port: opts.port ?? 0, ...(opts.token ? { token: opts.token } : {}) });
  } catch (err) {
    process.stderr.write(`klyro: web server failed to start: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
  const gated = handle.token.length > 0;
  process.stdout.write(`\n  Klyro Web — open this URL in your browser:\n\n    ${handle.url}\n\n  (localhost only${gated ? ' · this URL carries your session token — keep it private' : ''} · Ctrl+C to stop)\n\n`);
  process.stderr.write(`klyro: web serving ${cwd} on 127.0.0.1:${handle.port}\n`);

  await new Promise<void>((resolve) => {
    const done = (): void => {
      process.removeListener('SIGINT', done);
      process.removeListener('SIGTERM', done);
      resolve();
    };
    process.once('SIGINT', done);
    process.once('SIGTERM', done);
  });
  await handle.close().catch(() => undefined);
  return 0;
}
