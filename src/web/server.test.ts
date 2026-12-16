/**
 * Klyro Web server — HTTP/SSE integration tests with a scripted adapter.
 * No real provider, no network: the adapter replays canned StreamEvents
 * through the genuine runtime loop, policy engine, and session store.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { startWebServer, toChatMessages, settingsFromConfig, type WebServerHandle } from './server.js';
import { SessionStore } from '../persistence/store.js';
import type { ProviderAdapter, StreamEvent, CallRequest } from '../agent/provider-adapter.js';

function scriptedAdapter(script: StreamEvent[][]): ProviderAdapter {
  let i = 0;
  return {
    id: 'mock-web',
    async *stream(_req: CallRequest): AsyncIterable<StreamEvent> {
      const events = script[Math.min(i++, script.length - 1)] ?? [];
      for (const ev of events) yield ev;
    },
  };
}

function textReply(text: string): StreamEvent[] {
  return [
    { kind: 'message_start' },
    { kind: 'thinking_delta', text: 'thinking…' },
    { kind: 'text_delta', text },
    { kind: 'message_end', finishReason: 'stop', usage: { input: 10, output: 5 } },
  ];
}

function toolReply(id: string, name: string, argsJson: string, finalText: string): StreamEvent[][] {
  return [
    [
      { kind: 'message_start' },
      { kind: 'tool_call_start', id, name },
      { kind: 'tool_call_delta', id, argsJson },
      { kind: 'tool_call_end', id },
      { kind: 'message_end', finishReason: 'tool_calls' },
    ],
    [
      { kind: 'message_start' },
      { kind: 'text_delta', text: finalText },
      { kind: 'message_end', finishReason: 'stop' },
    ],
  ];
}

interface SseEvent { kind?: string; [k: string]: unknown }

async function collectChat(handle: WebServerHandle, body: Record<string, unknown>, onEvent?: (ev: SseEvent) => void): Promise<SseEvent[]> {
  const res = await fetch(`http://127.0.0.1:${handle.port}/api/chat`, {
    method: 'POST',
    // Browser-like Origin so tokenless boots pass the same-origin guard.
    headers: { 'content-type': 'application/json', Origin: `http://127.0.0.1:${handle.port}`, ...(handle.token ? { 'x-klyro-token': handle.token } : {}) },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(200);
  if (!res.body) throw new Error('expected SSE body');
  // Stream events live (not res.text()): approval_request blocks the run
  // until /api/approve resolves it, so the callback must fire mid-stream.
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  const events: SseEvent[] = [];
  let buffer = '';
  const pushChunk = (chunk: string): void => {
    buffer += chunk;
    let idx: number;
    while ((idx = buffer.indexOf('\n\n')) >= 0) {
      const block = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 2);
      for (const line of block.split('\n')) {
        if (!line.startsWith('data:')) continue;
        const payload = line.slice(5).trim();
        if (!payload) continue;
        const ev = JSON.parse(payload) as SseEvent;
        events.push(ev);
        onEvent?.(ev);
      }
    }
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    pushChunk(decoder.decode(value, { stream: true }));
  }
  pushChunk(decoder.decode());
  return events;
}

async function postApprove(handle: WebServerHandle, sessionId: string, requestId: string, choice: string): Promise<void> {
  const res = await fetch(`http://127.0.0.1:${handle.port}/api/approve`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', Origin: `http://127.0.0.1:${handle.port}`, ...(handle.token ? { 'x-klyro-token': handle.token } : {}) },
    body: JSON.stringify({ sessionId, requestId, choice }),
  });
  expect(res.status).toBe(200);
}

describe('settingsFromConfig', () => {
  it('masks the key and resolves provider/model/baseUrl', () => {
    const s = settingsFromConfig({
      provider: 'anthropic',
      baseURL: 'https://api.anthropic.com',
      apiKey: 'sk-ant-1234567890abcd',
      model: 'sonnet',
    });
    expect(s.provider).toBe('anthropic');
    expect(s.baseUrl).toBe('https://api.anthropic.com');
    expect(s.hasApiKey).toBe(true);
    expect(s.apiKeyMasked).not.toContain('1234567890');
    expect(s.apiKeyMasked).toContain('…');
    expect(s.model.length).toBeGreaterThan(0);
  });

  it('reports no key when unset', () => {
    const s = settingsFromConfig({});
    expect(s.hasApiKey).toBe(false);
    expect(s.apiKeyMasked).toBe('');
    expect(s.provider).toBe('openai');
  });
});

describe('toChatMessages', () => {
  it('keeps user/assistant text blocks and drops tool traffic', () => {
    const stored = [
      { role: 'user', content: [{ kind: 'text', text: 'hello' }] },
      { role: 'assistant', content: [{ kind: 'text', text: 'hi' }, { kind: 'tool_use', id: '1', name: 'read_file', input: {} }] },
      { role: 'tool', content: [{ kind: 'tool_result', output: 'secret' }] },
      { role: 'user', content: 'plain string content' },
    ];
    expect(toChatMessages(stored)).toEqual([
      { role: 'user', text: 'hello' },
      { role: 'assistant', text: 'hi' },
      { role: 'user', text: 'plain string content' },
    ]);
  });
});

describe('klyro web server', () => {
  let handle: WebServerHandle;
  let tmpRoot: string;
  let workCwd: string;
  let sessionsDir: string;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'klyro-web-'));
    workCwd = path.join(tmpRoot, 'work');
    sessionsDir = path.join(tmpRoot, 'sessions');
    fs.mkdirSync(workCwd, { recursive: true });
    fs.writeFileSync(path.join(workCwd, 'note.txt'), 'hello from disk\n', 'utf-8');
  });

  afterEach(async () => {
    await handle?.close().catch(() => undefined);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  // The built UI (web/index.html bundle) is gitignored build output, so a
  // fresh clone/CI runner has no web/ dir until `npm run build:web`. These
  // tests assert against the real bundle when present (dev machines) and a
  // fixture root when absent (CI) — either way the serving path is exercised.
  const fixtureRoot = (): string => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'klyro-web-root-'));
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><head><title>Klyro</title><script src="/assets/index-fixture.js"></script></head><body><div id="root"></div></body></html>', 'utf-8');
    fs.writeFileSync(path.join(dir, 'assets', 'index-fixture.js'), '/* klyro web fixture bundle */', 'utf-8');
    return dir;
  };
  const defaultWebRootExists = (): boolean =>
    fs.existsSync(path.join(process.cwd(), 'web', 'index.html')) ||
    fs.existsSync(path.join(process.cwd(), 'dist', 'web', 'index.html'));
  const webRootFor = (opts?: { forceFixture?: boolean }): string | undefined =>
    opts?.forceFixture || !defaultWebRootExists() ? fixtureRoot() : undefined;

  async function boot(script: StreamEvent[][], onApproveNeeded?: (ev: SseEvent) => Promise<void>, token: string | false = false, webRoot?: string): Promise<void> {
    handle = await startWebServer({
      cwd: workCwd,
      store: new SessionStore(sessionsDir),
      buildAdapter: () => scriptedAdapter(script),
      token,
      ...(webRoot ? { webRoot } : {}),
    });
    void onApproveNeeded;
  }

  const H = () => (handle.token ? { 'x-klyro-token': handle.token } : {});

  it('opens normally with no token when explicitly disabled, and serves health/settings', async () => {
    await boot([textReply('hi')], undefined, false, webRootFor());
    expect(handle.token).toBe('');
    expect(handle.url).not.toContain('?t=');

    const page = await fetch(`http://127.0.0.1:${handle.port}/`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('<title>Klyro</title>');
    expect(html).not.toContain('window.__KLYRO_TOKEN__=');

    // No token header at all must work when the gate is explicitly off.
    const health = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(health.status).toBe(200);
    const body = (await health.json()) as { ok: boolean; tools: number; cwd: string };
    expect(body.ok).toBe(true);
    expect(body.tools).toBeGreaterThan(10);
    expect(body.cwd).toBe(workCwd);

    const settings = await fetch(`http://127.0.0.1:${handle.port}/api/settings`);
    expect(settings.status).toBe(200);
    const s = (await settings.json()) as { provider: string; baseUrl: string; model: string };
    expect(s.provider).toBeDefined();
    expect(s.baseUrl.length).toBeGreaterThan(0);
    expect(typeof s.model).toBe('string');
  });

  it('generates a per-boot token by default; mutating calls without Origin are refused', async () => {
    handle = await startWebServer({
      cwd: workCwd,
      store: new SessionStore(sessionsDir),
      buildAdapter: () => scriptedAdapter([textReply('hi')]),
    });
    expect(handle.token.length).toBeGreaterThan(10);
    expect(handle.url).toContain(`?t=${handle.token}`);

    // Missing Origin + no token + mutating method ⇒ 403 (local-process guard).
    const noOrigin = await fetch(`http://127.0.0.1:${handle.port}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'hi', permissionMode: 'auto' }),
    });
    expect(noOrigin.status).toBe(403);

    // Valid token passes without an Origin (curl/tests).
    const withToken = await fetch(`http://127.0.0.1:${handle.port}/api/health`, { headers: H() });
    expect(withToken.status).toBe(200);
    const hb = (await withToken.json()) as { configured: boolean; model: string };
    // This dev machine may have a saved model configured; assert the
    // contract (configured ⟺ non-empty model), not a specific machine state.
    expect(hb.configured).toBe(hb.model.length > 0);
  });

  it('enforces the token when one is configured (opt-in gate)', async () => {
    const root = webRootFor();
    handle = await startWebServer({
      cwd: workCwd,
      store: new SessionStore(sessionsDir),
      buildAdapter: () => scriptedAdapter([textReply('hi')]),
      token: 'test-token-123',
      ...(root ? { webRoot: root } : {}),
    });
    expect(handle.url).toContain('?t=test-token-123');

    const noTok = await fetch(`http://127.0.0.1:${handle.port}/api/health`);
    expect(noTok.status).toBe(403);
    const badTok = await fetch(`http://127.0.0.1:${handle.port}/api/health`, { headers: { 'x-klyro-token': 'nope' } });
    expect(badTok.status).toBe(403);
    const good = await fetch(`http://127.0.0.1:${handle.port}/api/health`, { headers: H() });
    expect(good.status).toBe(200);

    const page = await fetch(`http://127.0.0.1:${handle.port}/?t=test-token-123`);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain('window.__KLYRO_TOKEN__');
    expect(html).toContain('test-token-123');
  });

  it('serves /assets/* without a token but never injects the token there', async () => {
    const root = webRootFor();
    handle = await startWebServer({
      cwd: workCwd,
      store: new SessionStore(sessionsDir),
      buildAdapter: () => scriptedAdapter([textReply('hi')]),
      token: 'test-token-456',
      ...(root ? { webRoot: root } : {}),
    });
    // /assets/* are EXEMPT from the gate (browser script/link fetches
    // can't carry the header; the bundle holds no secrets). A missing
    // asset 404s instead of the old 403 that blanked the page.
    const asset = await fetch(`http://127.0.0.1:${handle.port}/assets/index-nonexistent.js`);
    expect(asset.status).toBe(404);
    // The /assets/../index.html traversal variant must NOT receive the
    // injected token. (URL normalization maps it to /index.html, which
    // is not a routed page — no token is handed out off the '/' route.)
    const variant = await fetch(`http://127.0.0.1:${handle.port}/assets/../index.html`);
    expect(await variant.text()).not.toContain('window.__KLYRO_TOKEN__');
    // ?t= on a mutating API route must NOT authenticate (header required).
    const queryBoot = await fetch(`http://127.0.0.1:${handle.port}/api/chat?t=test-token-456`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: `http://127.0.0.1:${handle.port}` },
      body: JSON.stringify({ message: 'hi' }),
    });
    expect(queryBoot.status).toBe(403);
    // And the page itself: without a token → 403; with ?t= → 200 + injection.
    const noTok = await fetch(`http://127.0.0.1:${handle.port}/`);
    expect(noTok.status).toBe(403);
    const withTok = await fetch(`http://127.0.0.1:${handle.port}/?t=test-token-456`);
    expect(withTok.status).toBe(200);
    expect(await withTok.text()).toContain('window.__KLYRO_TOKEN__');
  });

  it('streams a text reply over SSE and persists the session', async () => {
    await boot([textReply('Task done.')]);
    const events = await collectChat(handle, { message: 'say hi' });
    expect(events[0]?.kind).toBe('session');
    expect(events.some((e) => e.kind === 'text_delta')).toBe(true);
    const result = events.find((e) => e.kind === 'result');
    expect(result?.status).toBe('complete');
    expect(result?.text).toBe('Task done.');

    const sid = String(events[0]?.sessionId);
    expect(sid).toBeTruthy();
    const listRes = await fetch(`http://127.0.0.1:${handle.port}/api/sessions`, { headers: H() });
    const list = (await listRes.json()) as { sessions: Array<{ id: string }> };
    expect(list.sessions.map((s) => s.id)).toContain(sid);

    const detailRes = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${sid}`, { headers: H() });
    const detail = (await detailRes.json()) as { messages: Array<{ role: string; text: string }> };
    expect(detail.messages.some((m) => m.role === 'user' && m.text === 'say hi')).toBe(true);
    expect(detail.messages.some((m) => m.role === 'assistant' && m.text === 'Task done.')).toBe(true);
  });

  it('executes a read_file tool call end-to-end through the runtime', async () => {
    await boot(toolReply('c1', 'read_file', JSON.stringify({ path: 'note.txt' }), 'Read it.'));
    const events = await collectChat(handle, { message: 'read note.txt' });
    expect(events.some((e) => e.kind === 'tool_call_start')).toBe(true);
    const toolResult = events.find((e) => e.kind === 'tool_result');
    expect(toolResult?.isError).toBe(false);
    expect(String(toolResult?.output)).toContain('hello from disk');
    expect(events.find((e) => e.kind === 'result')?.status).toBe('complete');
  });

  it('forwards shell approvals to the browser and honors deny', async () => {
    // 'npm run deploy' is not in the shell allowlist, so policy must ask.
    await boot(toolReply('c1', 'shell_exec', JSON.stringify({ command: 'npm run deploy' }), 'should not run'));
    let approvalSeen = false;
    let sessionId = '';
    const events = await collectChat(handle, { message: 'run echo' }, (ev) => {
      if (ev.kind === 'session') sessionId = String(ev.sessionId);
      if (ev.kind === 'approval_request') {
        approvalSeen = true;
        void postApprove(handle, sessionId, String(ev.requestId), 'deny');
      }
    });
    expect(sessionId).toBeTruthy();
    expect(approvalSeen).toBe(true);
    expect(events.find((e) => e.kind === 'result')?.status).toBe('complete');
    // the denied shell command must not have executed
    const toolResult = events.find((e) => e.kind === 'tool_result');
    expect(toolResult?.isError).toBe(true);
  });

  it('unblocks a parked approval when the run is aborted (no permanent 409)', async () => {
    await boot(toolReply('c1', 'shell_exec', JSON.stringify({ command: 'npm run deploy' }), 'should not run'));
    let sessionId = '';
    let approvalSeen = false;
    let abortOk: boolean | undefined;
    const chatPromise = collectChat(handle, { message: 'run echo' }, (ev) => {
      if (ev.kind === 'session') sessionId = String(ev.sessionId);
      if (ev.kind === 'approval_request') {
        approvalSeen = true;
        // Abort instead of clicking: the parked ask must settle with deny.
        // (include Origin: tokenless mutating calls are refused without one)
        void fetch(`http://127.0.0.1:${handle.port}/api/abort`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', Origin: `http://127.0.0.1:${handle.port}`, ...H() },
          body: JSON.stringify({ sessionId }),
        }).then(async (r) => {
          const j = (await r.json().catch(() => ({}))) as { ok?: boolean };
          abortOk = r.status === 200 && j.ok === true;
        }).catch(() => undefined);
      }
    });
    const events = await chatPromise;
    expect(approvalSeen).toBe(true);
    // The abort really reached a live run (not a 403/404 no-op).
    expect(abortOk).toBe(true);
    expect(events.find((e) => e.kind === 'result')?.status).toBeDefined();
    // Session must accept a new turn (not stuck "already running").
    // NOTE: turn 2 replays the same shell_exec script → it will ask again;
    // deny it via /api/approve so the run completes.
    const again = await collectChat(handle, { message: 'hi again', sessionId }, (ev) => {
      if (ev.kind === 'approval_request') {
        void postApprove(handle, sessionId, String(ev.requestId), 'deny');
      }
    });
    expect(again.find((e) => e.kind === 'result')?.status).toBe('complete');
  }, 30_000);

  it('rejects empty messages and unknown sessions', async () => {
    await boot([textReply('hi')]);
    const empty = await fetch(`http://127.0.0.1:${handle.port}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json', Origin: `http://127.0.0.1:${handle.port}`, ...H() }, body: JSON.stringify({ message: '  ' }),
    });
    expect(empty.status).toBe(400);
    const missing = await fetch(`http://127.0.0.1:${handle.port}/api/chat`, {
      method: 'POST', headers: { 'content-type': 'application/json', Origin: `http://127.0.0.1:${handle.port}`, ...H() },
      body: JSON.stringify({ message: 'hi', sessionId: 'deadbeefdeadbeefdeadbeefdeadbeef' }),
    });
    expect(missing.status).toBe(404);
  });

  it('refuses the models probe to metadata hosts (SSRF guard)', async () => {
    await boot([textReply('hi')]);
    const res = await fetch(`http://127.0.0.1:${handle.port}/api/settings/models`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Origin: `http://127.0.0.1:${handle.port}`, ...H() },
      body: JSON.stringify({ baseUrl: 'http://169.254.169.254/latest/meta-data/', provider: 'openai', apiKey: '' }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: string };
    expect(body.error).toMatch(/refused/);
  });

  it('does not let a concurrent POST double-run one session (409)', async () => {
    // A slow adapter keeps turn 1 "running" while turn 2 arrives.
    let release: (() => void) | undefined;
    const gate = new Promise<void>((r) => { release = r; });
    handle = await startWebServer({
      cwd: workCwd,
      store: new SessionStore(sessionsDir),
      token: false,
      buildAdapter: () => ({
        id: 'slow',
        async *stream(): AsyncIterable<StreamEvent> {
          await gate;
          yield { kind: 'message_start' };
          yield { kind: 'text_delta', text: 'slow done' };
          yield { kind: 'message_end', finishReason: 'stop' };
        },
      }),
    });
    // Create a session first so both POSTs target the same id.
    const created = await fetch(`http://127.0.0.1:${handle.port}/api/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json', Origin: `http://127.0.0.1:${handle.port}` },
      body: JSON.stringify({ task: 'race' }),
    });
    const { session } = (await created.json()) as { session: { id: string } };
    const headers = { 'content-type': 'application/json', Origin: `http://127.0.0.1:${handle.port}` };
    const p1 = fetch(`http://127.0.0.1:${handle.port}/api/chat`, { method: 'POST', headers, body: JSON.stringify({ message: 'one', sessionId: session.id }) });
    // Give p1 a tick to reserve, then fire the duplicate.
    await new Promise((r) => setTimeout(r, 150));
    const p2 = await fetch(`http://127.0.0.1:${handle.port}/api/chat`, { method: 'POST', headers, body: JSON.stringify({ message: 'two', sessionId: session.id }) });
    expect(p2.status).toBe(409);
    release?.();
    const r1 = await p1;
    expect(r1.status).toBe(200);
  });

  it('creates and deletes sessions via the API', async () => {
    await boot([textReply('hi')]);
    const created = await fetch(`http://127.0.0.1:${handle.port}/api/sessions`, {
      method: 'POST', headers: { 'content-type': 'application/json', ...H() },
      body: JSON.stringify({ task: 'new chat task' }),
    });
    expect(created.status).toBe(201);
    const { session } = (await created.json()) as { session: { id: string } };
    const del = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${session.id}`, { method: 'DELETE', headers: H() });
    expect(del.status).toBe(200);
    const gone = await fetch(`http://127.0.0.1:${handle.port}/api/sessions/${session.id}`, { headers: H() });
    expect(gone.status).toBe(404);
  });
});
