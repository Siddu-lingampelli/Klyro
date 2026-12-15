/**
 * Klyro Web API client — same-origin calls to the `klyro web` server.
 * The server generates a per-boot token by default and the printed URL
 * carries it (?t=…); we persist it to localStorage so reloads keep
 * working without the query string. The server also injects
 * window.__KLYRO_TOKEN__ when the gate is on.
 */

declare global {
  interface Window {
    __KLYRO_TOKEN__?: string;
  }
}

const TOKEN_KEY = 'klyro-web:token';

function loadToken(): string {
  const injected = typeof window.__KLYRO_TOKEN__ === 'string' ? window.__KLYRO_TOKEN__ : '';
  const fromQuery = new URLSearchParams(location.search).get('t') || '';
  const token = injected || fromQuery;
  if (token) {
    try {
      localStorage.setItem(TOKEN_KEY, token);
    } catch {
      /* private mode — query/injected token still works this load */
    }
    return token;
  }
  try {
    return localStorage.getItem(TOKEN_KEY) || '';
  } catch {
    return '';
  }
}

export const TOKEN: string = loadToken();

export function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return TOKEN ? {'x-klyro-token': TOKEN, ...extra} : {...extra};
}

export interface ProviderSettings {
  provider: 'openai' | 'anthropic';
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyMasked: string;
}

export interface HealthInfo {
  ok: boolean;
  /** '' when nothing is configured — the UI then prompts to save settings. */
  model: string;
  configured?: boolean;
  provider: string;
  cwd: string;
  tools: number;
  version: string;
  hasApiKey: boolean;
}

export interface SessionSummary {
  id: string;
  title: string;
  task?: string;
  status: string;
  cwd?: string;
  model?: string;
  createdAt: number;
  updatedAt: number;
}

export interface ChatMessageData {
  role: 'user' | 'assistant';
  text: string;
}

export interface SessionDetail {
  session: SessionSummary;
  messages: ChatMessageData[];
  tools: Array<{name: string; isError: boolean; at: number}>;
}

export interface ChatRequestBody {
  sessionId?: string;
  message: string;
  model?: string;
  provider?: string;
  baseUrl?: string;
  permissionMode?: string;
  verify?: boolean;
}

export async function apiFetch(path: string, opts: RequestInit = {}): Promise<unknown> {
  const res = await fetch(path, {
    ...opts,
    headers: {'content-type': 'application/json', ...authHeaders(), ...(opts.headers as Record<string, string> | undefined)},
  });
  if (!res.ok) {
    let detail = res.statusText;
    try {
      detail = ((await res.json()) as {error?: string}).error || detail;
    } catch {
      /* keep statusText */
    }
    throw new Error(`HTTP ${res.status} — ${detail}`);
  }
  return res.status === 204 ? null : res.json();
}

export async function fetchHealth(): Promise<HealthInfo | null> {
  try {
    const res = await fetch('/api/health', {headers: authHeaders()});
    if (!res.ok) return null;
    return (await res.json()) as HealthInfo;
  } catch {
    return null;
  }
}

export async function fetchSettings(): Promise<ProviderSettings | null> {
  try {
    const res = await fetch('/api/settings', {headers: authHeaders()});
    if (!res.ok) return null;
    return (await res.json()) as ProviderSettings;
  } catch {
    return null;
  }
}

export async function saveSettings(payload: {
  provider: string;
  baseUrl: string;
  apiKey: string;
  model: string;
}): Promise<ProviderSettings> {
  const res = await fetch('/api/settings', {
    method: 'PUT',
    headers: {'content-type': 'application/json', ...authHeaders()},
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {error?: string} & Partial<ProviderSettings>;
  if (!res.ok) throw new Error(data.error || 'Could not save settings');
  return data as ProviderSettings;
}

export async function fetchModels(payload: {provider: string; baseUrl: string; apiKey: string}): Promise<string[]> {
  const res = await fetch('/api/settings/models', {
    method: 'POST',
    headers: {'content-type': 'application/json', ...authHeaders()},
    body: JSON.stringify(payload),
  });
  const data = (await res.json().catch(() => ({}))) as {error?: string; models?: string[]};
  if (!res.ok) throw new Error(data.error || 'Could not fetch models');
  return Array.isArray(data.models) ? data.models : [];
}

export async function fetchSessions(): Promise<SessionSummary[]> {
  const data = (await apiFetch('/api/sessions')) as {sessions?: SessionSummary[]};
  return data.sessions ?? [];
}

export async function fetchSession(id: string): Promise<SessionDetail> {
  return (await apiFetch('/api/sessions/' + encodeURIComponent(id))) as SessionDetail;
}

export async function deleteSession(id: string): Promise<void> {
  await apiFetch('/api/sessions/' + encodeURIComponent(id), {method: 'DELETE'});
}

export async function postApprove(sessionId: string | null, requestId: string, choice: string): Promise<void> {
  await fetch('/api/approve', {
    method: 'POST',
    headers: {'content-type': 'application/json', ...authHeaders()},
    body: JSON.stringify({sessionId, requestId, choice}),
  }).catch(() => undefined);
}

export async function postAbort(sessionId: string): Promise<void> {
  await fetch('/api/abort', {
    method: 'POST',
    headers: {'content-type': 'application/json', ...authHeaders()},
    body: JSON.stringify({sessionId}),
  }).catch(() => undefined);
}
