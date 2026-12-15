/**
 * Klyro Web — Astryx redesign.
 *
 * Built on the Astryx `ai-chat` template frame (ChatLayout + ChatComposer +
 * ChatMessageList + ChatToolCalls) with Klyro's real backend:
 * sessions sidebar, SSE streaming (/api/chat), tool calls, verification
 * notes, inline approvals, and the API settings panel. When no server is
 * reachable the UI falls back to a scripted demo agent so the layout can
 * be reviewed standalone.
 */

import '@astryxdesign/core/reset.css';
import '@astryxdesign/core/astryx.css';

import {StrictMode, useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {createRoot} from 'react-dom/client';

import {Theme} from '@astryxdesign/core/theme';
import {themes, defaultThemeSlug} from '../src/astryx-themes';
import {AppShell} from '@astryxdesign/core/AppShell';
import {TopNav, TopNavHeading} from '@astryxdesign/core/TopNav';
import {SideNav, SideNavHeading, SideNavItem, SideNavSection} from '@astryxdesign/core/SideNav';
import {HStack, VStack, StackItem} from '@astryxdesign/core/Layout';
import {Heading, Text} from '@astryxdesign/core/Text';
import {Button} from '@astryxdesign/core/Button';
import {Icon} from '@astryxdesign/core/Icon';
import {Badge} from '@astryxdesign/core/Badge';
import {Dialog, DialogHeader} from '@astryxdesign/core/Dialog';
import {Selector} from '@astryxdesign/core/Selector';
import {Switch} from '@astryxdesign/core/Switch';
import {TextInput} from '@astryxdesign/core/TextInput';
import {CodeBlock} from '@astryxdesign/core/CodeBlock';
import {Collapsible} from '@astryxdesign/core/Collapsible';
import {Banner} from '@astryxdesign/core/Banner';
import {useToast} from '@astryxdesign/core/Toast';
import {
  ChatComposer,
  ChatComposerInput,
  ChatLayout,
  ChatMessage,
  ChatMessageBubble,
  ChatMessageList,
  ChatMessageMetadata,
  ChatSystemMessage,
  ChatToolCalls,
  type ChatToolCallItem,
} from '@astryxdesign/core/Chat';
import {Markdown} from '@astryxdesign/core/Markdown';
import {Avatar} from '@astryxdesign/core/Avatar';
import {ClickableCard} from '@astryxdesign/core/ClickableCard';
import {
  ComputerDesktopIcon,
  Cog6ToothIcon,
  MoonIcon,
  SunIcon,
  PlusIcon,
  ChatBubbleLeftIcon,
  TrashIcon,
  MagnifyingGlassIcon,
} from '@heroicons/react/24/outline';

import {
  TOKEN,
  authHeaders,
  deleteSession as apiDeleteSession,
  fetchHealth,
  fetchModels,
  fetchSession,
  fetchSessions,
  fetchSettings,
  postAbort,
  postApprove,
  saveSettings,
  type ChatRequestBody,
  type HealthInfo,
  type ProviderSettings,
  type SessionSummary,
} from './api';

/* ---------------- types ---------------- */

type ToolState = 'running' | 'ok' | 'err';

interface ToolEntry {
  id: string;
  name: string;
  state: ToolState;
  summary: string;
  input?: unknown;
  output?: unknown;
  durationMs?: number;
}

interface NoteEntry {
  text: string;
  kind: 'info' | 'ok' | 'err' | 'warn';
}

interface ChatMsg {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  thinking?: string;
  tools?: ToolEntry[];
  notes?: NoteEntry[];
  meta?: string;
  ts: number;
}

interface DeviceChat {
  id: string;
  title: string;
  messages: ChatMsg[];
  updatedAt: number;
}

interface ApprovalReq {
  requestId: string;
  toolName: string;
  reason?: string;
  summary?: string;
  resolve: (choice: string) => void;
}

type ThemeMode = 'light' | 'dark' | 'system';

const store = {
  get<T>(k: string, fallback: T): T {
    try {
      const v = localStorage.getItem('klyro-web:' + k);
      return v === null ? fallback : (JSON.parse(v) as T);
    } catch {
      return fallback;
    }
  },
  set(k: string, v: unknown): void {
    try {
      localStorage.setItem('klyro-web:' + k, JSON.stringify(v));
    } catch {
      /* private mode */
    }
  },
};

function relTime(ts: number): string {
  if (!ts) return '';
  const s = Math.floor((Date.now() - ts) / 1000);
  if (s < 60) return 'now';
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  const d = Math.floor(s / 86400);
  return d < 30 ? `${d}d` : new Date(ts).toLocaleDateString();
}

function sessionDayLabel(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return 'Today';
  const y = new Date(now);
  y.setDate(now.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  if (now.getTime() - d.getTime() < 7 * 86400000) return 'Last 7 days';
  return 'Older';
}

function toolTarget(name: string, input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const rec = input as Record<string, unknown>;
  const pick = (...keys: string[]): string => {
    for (const k of keys) {
      const v = rec[k];
      if (typeof v === 'string' && v) return v;
    }
    return '';
  };
  if (name === 'shell_exec' || name === 'run_verify') return pick('command');
  if (['read_file', 'write_file', 'edit_file', 'multi_edit', 'list_directory'].includes(name)) return pick('path');
  if (name === 'grep' || name === 'glob') return pick('pattern');
  if (name === 'web_fetch') return pick('url');
  if (name === 'apply_patch') return 'patch';
  return pick('path', 'command', 'pattern', 'url', 'query');
}

function toolStatus(state: ToolState): 'pending' | 'running' | 'complete' | 'error' {
  if (state === 'running') return 'running';
  if (state === 'err') return 'error';
  return 'complete';
}

function uid(): string {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
}

/* ---------------- demo agent (no server) ---------------- */

const DEMO_SCRIPTS: Array<{
  thinking: string;
  tools: Array<{name: string; input: Record<string, unknown>; output: string}>;
  answer: string;
  approve?: boolean;
}> = [
  {
    thinking: 'Let me look at the project structure first, then the runtime.',
    tools: [
      {name: 'list_directory', input: {path: '.'}, output: 'src/\n  agent/\n  cli/\n  tools/\n  tui/\npackage.json (klyro 1.0.22)'},
      {
        name: 'read_file',
        input: {path: 'src/agent/runtime.ts'},
        output: '1  /** Agent runtime — the core autonomous loop. */\n2  export async function run(opts, deps) { … }',
      },
    ],
    answer:
      "Here's what I found:\n\n- **`src/agent/runtime.ts`** — the autonomous loop (stream → policy → tools → verify).\n- **`src/cli/run.ts`** — one-shot `klyro run` wiring.\n\nThe structure is clean: providers sit behind `ProviderAdapter`, and every tool call passes the policy engine before executing.",
  },
  {
    thinking: 'The failing check points at the retry backoff. I will patch the exponent cap and re-run.',
    tools: [
      {
        name: 'edit_file',
        input: {path: 'src/agent/retry.ts', find: '2 ** attempt', replace: '2 ** Math.min(attempt, 4)'},
        output: '1 replacement\n- 2 ** attempt\n+ 2 ** Math.min(attempt, 4)',
      },
      {name: 'run_verify', input: {command: 'npm test'}, output: '✓ 1284 tests passed (117 files)'},
    ],
    answer:
      'Fixed. The backoff exponent was unbounded, so retries could sleep for minutes.\n\n```ts\n// before\nconst delay = base * 2 ** attempt;\n// after\nconst delay = base * 2 ** Math.min(attempt, 4);\n```\n\nVerification: **1284/1284 tests passing**.',
  },
  {
    thinking: 'A shell command needs approval here — try Deny and watch the flow.',
    tools: [{name: 'shell_exec', input: {command: 'npm run build'}, output: '(waiting for approval…)'}],
    approve: true,
    answer: 'Build succeeded — `tsc` clean, no type errors.',
  },
];

const PROVIDER_PRESETS = [
  {label: 'Groq', provider: 'openai', baseUrl: 'https://api.groq.com/openai/v1', model: 'openai/gpt-oss-20b'},
  {label: 'OpenRouter', provider: 'openai', baseUrl: 'https://openrouter.ai/api/v1', model: 'openai/gpt-oss-20b'},
  {label: 'OpenAI', provider: 'openai', baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini'},
  {label: 'Anthropic', provider: 'anthropic', baseUrl: 'https://api.anthropic.com', model: 'claude-3-5-sonnet-20240620'},
  {label: 'Ollama (local)', provider: 'openai', baseUrl: 'http://localhost:11434/v1', model: 'llama3.2'},
  {label: 'LM Studio (local)', provider: 'openai', baseUrl: 'http://localhost:1234/v1', model: 'local-model'},
];

const DEMO_MODELS = ['openai/gpt-oss-20b', 'gpt-4o-mini', 'claude-3-5-sonnet-20240620', 'llama3.2 (local)'];
// NOTE: 'auto' (approvals-off) is intentionally NOT offered here — the
// server refuses it from the browser. Approvals-off is a local CLI
// decision (`klyro run --permission-mode auto`), never a web request.
const PERMISSION_MODES = [
  {value: 'default', label: 'Ask when needed'},
  {value: 'accept-edits', label: 'Auto-accept edits'},
  {value: 'plan', label: 'Plan only'},
];

/* ---------------- app ---------------- */

function App() {
  const showToast = useToast();

  const [demo, setDemo] = useState(false);
  const [health, setHealth] = useState<HealthInfo | null>(null);
  const [settings, setSettings] = useState<ProviderSettings | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [deviceChats, setDeviceChats] = useState<Record<string, DeviceChat>>(() => store.get('demoChats', {}));
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [messages, setMessages] = useState<ChatMsg[]>([]);
  const [running, setRunning] = useState(false);
  const [search, setSearch] = useState('');
  const [model, setModel] = useState<string>(() => store.get('model', ''));
  const [models, setModels] = useState<string[]>(DEMO_MODELS);
  const [mode, setMode] = useState<string>(() => {
    const saved = store.get('mode', 'default');
    // Older builds persisted 'auto' from localStorage — the server now
    // refuses it from the browser, so sanitize to 'default' on boot.
    return saved === 'auto' || !['default', 'accept-edits', 'plan'].includes(saved) ? 'default' : saved;
  });
  const [verify, setVerify] = useState<boolean>(() => store.get('verify', true) !== false);
  const [themeMode, setThemeMode] = useState<ThemeMode>(() => store.get('themeMode', 'system'));
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [pendingApproval, setPendingApproval] = useState<ApprovalReq | null>(null);
  const [draft, setDraft] = useState('');
  const composerInputRef = useRef<{focus: () => void; insertText?: (t: string) => void} | null>(null);
  // Below md (768px) AppShell uses its mobile bar: lean end cluster only.
  const [isNarrow, setIsNarrow] = useState(() => typeof window !== 'undefined' && window.innerWidth < 768);
  useEffect(() => {
    const onResize = () => setIsNarrow(window.innerWidth < 768);
    onResize();
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  const abortRef = useRef<AbortController | null>(null);
  const demoAbortRef = useRef(false);
  const demoTurnRef = useRef(0);
  const settingsRef = useRef<ProviderSettings | null>(null);
  settingsRef.current = settings;
  const modelRef = useRef(model);
  modelRef.current = model;
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const verifyRef = useRef(verify);
  verifyRef.current = verify;
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  const toast = useCallback(
    (body: string, type: 'info' | 'error' = 'info') => {
      showToast({body, type, uniqueID: 'klyro-' + body.slice(0, 24)});
    },
    [showToast],
  );

  const persistDeviceChats = useCallback((next: Record<string, DeviceChat>) => {
    setDeviceChats(next);
    store.set('demoChats', next);
  }, []);

  const deviceChatsRef = useRef(deviceChats);
  deviceChatsRef.current = deviceChats;
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  const updateAssistant = useCallback((id: string, patch: Partial<ChatMsg>) => {
    setMessages((prev) => prev.map((m) => (m.id === id ? {...m, ...patch} : m)));
  }, []);

  const upsertTool = useCallback(
    (msgId: string, tool: ToolEntry) => {
      setMessages((prev) =>
        prev.map((m) => {
          if (m.id !== msgId) return m;
          const tools = [...(m.tools ?? [])];
          const idx = tools.findIndex((t) => t.id === tool.id);
          if (idx >= 0) tools[idx] = {...tools[idx], ...tool};
          else tools.push(tool);
          return {...m, tools};
        }),
      );
    },
    [],
  );

  const pushNote = useCallback((msgId: string, text: string, kind: NoteEntry['kind']) => {
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId ? {...m, notes: [...(m.notes ?? []), {text, kind}]} : m)),
    );
  }, []);

  /* ---------- sessions ---------- */
  const refreshSessions = useCallback(async () => {
    if (demo) {
      const list = Object.values(deviceChats)
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .map((c) => ({id: c.id, title: c.title, status: 'complete', createdAt: c.updatedAt, updatedAt: c.updatedAt}));
      setSessions(list);
      return;
    }
    try {
      setSessions(await fetchSessions());
    } catch {
      setSessions([]);
    }
  }, [demo, deviceChats]);

  const newChat = useCallback(() => {
    demoAbortRef.current = true;
    abortRef.current?.abort();
    setRunning(false);
    setSessionId(null);
    setMessages([]);
  }, []);

  const openSession = useCallback(
    async (id: string) => {
      if (demo) {
        const chat = deviceChats[id];
        if (!chat) return;
        setSessionId(id);
        setMessages(chat.messages);
        return;
      }
      try {
        const data = await fetchSession(id);
        setSessionId(data.session.id);
        setMessages(
          data.messages.map((m) => ({
            id: uid(),
            role: m.role,
            text: m.text,
            tools: [],
            notes: [],
            thinking: '',
            ts: data.session.updatedAt,
          })),
        );
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Could not open chat', 'error');
      }
    },
    [demo, deviceChats, toast],
  );

  const removeSession = useCallback(
    async (id: string) => {
      if (demo) {
        const next = {...deviceChats};
        delete next[id];
        persistDeviceChats(next);
        if (sessionId === id) newChat();
        return;
      }
      try {
        await apiDeleteSession(id);
        if (sessionId === id) newChat();
        void refreshSessions();
        toast('Chat deleted');
      } catch (err) {
        toast(err instanceof Error ? err.message : 'Could not delete chat', 'error');
      }
    },
    [demo, deviceChats, persistDeviceChats, sessionId, newChat, refreshSessions, toast],
  );

  /* ---------- approvals ---------- */
  const showApproval = useCallback((req: Omit<ApprovalReq, 'resolve'>): Promise<string> => {
    return new Promise((resolve) => {
      setPendingApproval({...req, resolve});
    });
  }, []);

  const resolveApproval = useCallback(
    (choice: string) => {
      setPendingApproval((prev) => {
        if (prev) prev.resolve(choice);
        return null;
      });
    },
    [],
  );

  /* ---------- send: real server (SSE) ---------- */
  const sendReal = useCallback(
    async (text: string, assistantId: string) => {
      const ac = new AbortController();
      abortRef.current = ac;
      const body: ChatRequestBody = {
        sessionId: sessionIdRef.current || undefined,
        message: text,
        model: modelRef.current || undefined,
        provider: settingsRef.current?.provider || undefined,
        baseUrl: settingsRef.current?.baseUrl || undefined,
        permissionMode: modeRef.current || 'default',
        verify: verifyRef.current,
      };
      let res: Response;
      try {
        res = await fetch('/api/chat', {
          method: 'POST',
          headers: {'content-type': 'application/json', ...authHeaders()},
          body: JSON.stringify(body),
          signal: ac.signal,
        });
      } catch (err) {
        if (ac.signal.aborted) {
          updateAssistant(assistantId, {text: 'Stopped.'});
          return;
        }
        throw err;
      }
      if (!res.ok || !res.body) {
        let detail = 'Server error';
        try {
          detail = ((await res.json()) as {error?: string}).error || detail;
        } catch {
          /* noop */
        }
        throw new Error(detail);
      }

      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      const toolById = new Map<string, ToolEntry>();

      const handleEvent = (ev: Record<string, unknown>) => {
        const kind = String(ev.kind ?? '');
        switch (kind) {
          case 'session':
            if (typeof ev.sessionId === 'string') setSessionId(ev.sessionId);
            break;
          case 'text_delta': {
            const delta = typeof ev.text === 'string' ? ev.text : '';
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? {...m, text: (m.text ?? '') + delta} : m)),
            );
            break;
          }
          case 'thinking_delta': {
            const delta = typeof ev.text === 'string' ? ev.text : '';
            setMessages((prev) =>
              prev.map((m) => (m.id === assistantId ? {...m, thinking: (m.thinking ?? '') + delta} : m)),
            );
            break;
          }
          case 'tool_call_start': {
            const t: ToolEntry = {
              id: String(ev.id ?? uid()),
              name: String(ev.name ?? 'tool'),
              state: 'running',
              summary: '',
            };
            toolById.set(t.id, t);
            upsertTool(assistantId, t);
            break;
          }
          case 'tool_call_end': {
            const id = String(ev.id ?? '');
            const t = toolById.get(id);
            if (t) {
              t.input = ev.input;
              t.summary = toolTarget(t.name, ev.input);
              upsertTool(assistantId, {...t});
            }
            break;
          }
          case 'tool_result': {
            const id = String(ev.id ?? '');
            const t = toolById.get(id);
            if (t) {
              t.state = ev.isError ? 'err' : 'ok';
              t.output = ev.output;
              if (typeof ev.latencyMs === 'number') t.durationMs = ev.latencyMs;
              t.summary = t.summary || toolTarget(t.name, t.input);
              upsertTool(assistantId, {...t});
            }
            break;
          }
          case 'policy_decision':
            if (ev.action !== 'allow') {
              pushNote(
                assistantId,
                `Policy ${String(ev.action)}: ${String(ev.name)}${ev.reason ? ` — ${String(ev.reason)}` : ''}`,
                ev.action === 'deny' ? 'warn' : 'info',
              );
            }
            break;
          case 'verification_started':
            pushNote(assistantId, `Verifying — ${String(ev.command ?? '')}`, 'info');
            break;
          case 'verification_succeeded':
            pushNote(assistantId, `✓ Verification passed (${String(ev.command ?? '')})`, 'ok');
            break;
          case 'verification_failed':
            pushNote(assistantId, `Verification failed — ${String(ev.reason ?? '').slice(0, 300)}`, 'err');
            break;
          case 'repair_started':
            pushNote(
              assistantId,
              `Repair attempt ${String(ev.attempt ?? '')}/${String(ev.maxAttempts ?? '')}${ev.reason ? ` — ${String(ev.reason).slice(0, 200)}` : ''}`,
              'warn',
            );
            break;
          case 'budget_warning':
            pushNote(assistantId, `Budget ${Math.round(Number(ev.ratio ?? 0) * 100)}% used`, 'warn');
            break;
          case 'approval_request': {
            const reqId = String(ev.requestId ?? '');
            const toolName = String(ev.toolName ?? 'tool');
            void showApproval({
              requestId: reqId,
              toolName,
              reason: typeof ev.reason === 'string' ? ev.reason : undefined,
              summary: typeof ev.summary === 'string' ? ev.summary : undefined,
            }).then(async (choice) => {
              await postApprove(sessionIdRef.current, reqId, choice);
              pushNote(
                assistantId,
                choice === 'deny'
                  ? `Denied ${toolName}`
                  : `Approved ${toolName}${choice === 'always' ? ' (remembered)' : ''}`,
                choice === 'deny' ? 'warn' : 'ok',
              );
            });
            break;
          }
          case 'result': {
            const secs = typeof ev.total_ms === 'number' ? `${(ev.total_ms / 1000).toFixed(1)}s` : '';
            const usage = ev.usage as {input?: number; output?: number} | undefined;
            const toks = usage ? `${usage.input ?? 0} in / ${usage.output ?? 0} out` : '';
            const meta = [
              ev.status ? `status: ${String(ev.status)}` : '',
              ev.steps ? `${String(ev.steps)} steps` : '',
              ev.toolCalls ? `${String(ev.toolCalls)} tools` : '',
              toks,
              secs,
            ]
              .filter(Boolean)
              .join(' · ');
            updateAssistant(assistantId, {
              text: typeof ev.text === 'string' && ev.text ? ev.text : undefined,
              meta: meta || undefined,
            });
            break;
          }
          case 'error':
            pushNote(assistantId, String(ev.message ?? 'Run failed'), 'err');
            break;
          default:
            break;
        }
      };

      try {
        for (;;) {
          const {done, value} = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, {stream: true});
          let idx: number;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const chunk = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            for (const line of chunk.split('\n')) {
              if (!line.startsWith('data:')) continue;
              const payload = line.slice(5).trim();
              if (!payload) continue;
              try {
                handleEvent(JSON.parse(payload) as Record<string, unknown>);
              } catch {
                /* malformed event */
              }
            }
          }
        }
      } catch (err) {
        if (ac.signal.aborted) {
          setMessages((prev) => prev.map((m) => (m.id === assistantId && !m.text ? {...m, text: m.text || 'Stopped.'} : m)));
          return;
        }
        throw err;
      } finally {
        abortRef.current = null;
      }
    },
    [showApproval, updateAssistant, upsertTool, pushNote],
  );

  /* ---------- send: demo agent ---------- */
  const sendDemo = useCallback(
    async (assistantId: string) => {
      const script = DEMO_SCRIPTS[demoTurnRef.current++ % DEMO_SCRIPTS.length];
      const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const alive = () => !demoAbortRef.current;

      updateAssistant(assistantId, {thinking: ''});
      for (const ch of script.thinking) {
        if (!alive()) break;
        setMessages((prev) =>
          prev.map((m) => (m.id === assistantId ? {...m, thinking: (m.thinking ?? '') + ch} : m)),
        );
        await sleep(14);
      }

      const entries: ToolEntry[] = [];
      for (const t of script.tools) {
        if (!alive()) break;
        const entry: ToolEntry = {
          id: uid(),
          name: t.name,
          state: 'running',
          summary: toolTarget(t.name, t.input),
          input: t.input,
        };
        entries.push(entry);
        upsertTool(assistantId, entry);
        await sleep(600);
      }

      if (script.approve && alive()) {
        const choice = await showApproval({
          requestId: 'demo-approval',
          toolName: 'shell_exec',
          reason: 'Shell commands need approval before they run.',
          summary: 'npm run build',
        });
        const first = entries[0];
        if (first) {
          upsertTool(assistantId, {
            ...first,
            state: choice === 'deny' ? 'err' : 'ok',
            output: choice === 'deny' ? 'Denied by user.' : first.output ?? script.tools[0].output,
          });
        }
        pushNote(
          assistantId,
          choice === 'deny' ? 'Denied shell_exec' : `Approved shell_exec${choice === 'always' ? ' (remembered)' : ''}`,
          choice === 'deny' ? 'warn' : 'ok',
        );
        if (choice === 'deny') {
          updateAssistant(assistantId, {text: "Understood — I won't run that command. Nothing was executed.", meta: 'status: complete · demo'});
          return;
        }
        await sleep(450);
      } else {
        for (let i = 0; i < entries.length; i++) {
          if (!alive()) break;
          upsertTool(assistantId, {...entries[i], state: 'ok', output: script.tools[i].output});
          await sleep(320);
        }
      }

      const words = script.answer.split(/(?<=\s)/);
      let shown = '';
      for (const w of words) {
        if (!alive()) break;
        shown += w;
        setMessages((prev) => prev.map((m) => (m.id === assistantId ? {...m, text: shown} : m)));
        await sleep(20);
      }
      if (script.tools.some((t) => t.name === 'run_verify')) {
        pushNote(assistantId, '✓ Verification passed (npm test)', 'ok');
      }
      updateAssistant(assistantId, {text: shown || script.answer, meta: 'status: complete · demo'});
    },
    [showApproval, updateAssistant, upsertTool, pushNote],
  );

  const onSend = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text || running) return;
      // Nothing configured yet: the server would 400 — guide the user to
      // the settings panel instead of a cryptic provider error.
      if (!demo && health !== null && health.configured === false && !(modelRef.current || '').trim()) {
        setSettingsOpen(true);
        toast('No model configured — save a base URL, key and model in API settings first.', 'error');
        return;
      }
      setDraft('');
      // Demo chats need an id before the first turn completes, so the
      // finally-block can persist them and a reload can restore them.
      if (demo && !sessionIdRef.current) {
        const id = 'chat-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 7);
        setSessionId(id);
        sessionIdRef.current = id;
      }
      const userMsg: ChatMsg = {id: uid(), role: 'user', text, ts: Date.now()};
      const assistantMsg: ChatMsg = {id: uid(), role: 'assistant', text: '', thinking: '', tools: [], notes: [], ts: Date.now()};
      setMessages((prev) => [...prev, userMsg, assistantMsg]);
      setRunning(true);
      demoAbortRef.current = false;
      try {
        if (demo) await sendDemo(assistantMsg.id);
        else await sendReal(text, assistantMsg.id);
      } catch (err) {
        pushNote(assistantMsg.id, demo ? 'Demo stopped.' : err instanceof Error ? err.message : 'Something went wrong', 'err');
      } finally {
        setRunning(false);
        demoAbortRef.current = false;
        if (demo) {
          const chatId = sessionIdRef.current;
          if (chatId) {
            const all = messagesRef.current;
            const title = all.find((m) => m.role === 'user')?.text.slice(0, 60) || 'New chat';
            persistDeviceChats({
              ...deviceChatsRef.current,
              [chatId]: {id: chatId, title, messages: all, updatedAt: Date.now()},
            });
          }
        }
        void refreshSessions();
      }
    },
    [demo, running, pushNote, sendDemo, sendReal, deviceChats, persistDeviceChats, refreshSessions],
  );

  const onStop = useCallback(async () => {
    demoAbortRef.current = true;
    abortRef.current?.abort();
    if (!demo && sessionId) await postAbort(sessionId);
    if (pendingApproval) resolveApproval('deny');
  }, [demo, sessionId, pendingApproval, resolveApproval]);

  const onToggleTheme = useCallback(() => {
    setThemeMode((cur) => {
      const next: ThemeMode = cur === 'system' ? 'light' : cur === 'light' ? 'dark' : 'system';
      store.set('themeMode', next);
      return next;
    });
  }, []);

  /* ---------- boot ---------- */
  useEffect(() => {
    let cancelled = false;
    (async () => {
      const h = await fetchHealth();
      if (cancelled) return;
      if (h?.ok) {
        setDemo(false);
        setHealth(h);
        const s = await fetchSettings();
        if (!cancelled && s) setSettings(s);
        const primary = s?.model || h.model;
        if (primary) {
          setModels((prev) => [primary, ...prev.filter((m) => m !== primary && m !== 'llama3.2 (local)')]);
          setModel((cur) => (cur && cur !== primary ? cur : primary));
        }
        try {
          setSessions(await fetchSessions());
        } catch {
          setSessions([]);
        }
      } else {
        setDemo(true);
        setHealth(null);
        // Restore the most recent demo chat so a reload doesn't lose it.
        const saved = store.get<Record<string, DeviceChat>>('demoChats', {});
        const latest = Object.values(saved).sort((a, b) => b.updatedAt - a.updatedAt)[0];
        if (latest) {
          setSessionId(latest.id);
          sessionIdRef.current = latest.id;
          setMessages(latest.messages);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (demo) void refreshSessions();
  }, [demo, refreshSessions]);

  /* ---------- derived ---------- */
  const groupedSessions = useMemo(() => {
    const q = search.trim().toLowerCase();
    const items = sessions.filter((s) => !q || (s.title || s.task || '').toLowerCase().includes(q));
    const groups: Array<{label: string; items: SessionSummary[]}> = [];
    let last: string | null = null;
    for (const s of items) {
      const label = sessionDayLabel(s.updatedAt);
      if (label !== last) {
        groups.push({label, items: []});
        last = label;
      }
      groups[groups.length - 1].items.push(s);
    }
    return groups;
  }, [sessions, search]);

  const suggestions = [
    ['Explore this repo', 'Map the structure and explain how it’s organised'],
    ['Fix the failing tests', 'Find what’s broken and repair it'],
    ['Add a feature', 'Describe it — Klyro plans, builds, and tests it'],
    ['Review recent changes', 'Critique the current diff for bugs and risks'],
  ] as const;

  const sidebar = (
    <SideNav
      aria-label="Conversations"
      header={
        <SideNavHeading
          heading="Klyro"
          subheading="coding agent"
          icon={<Avatar name="Klyro" size="sm" shape="rounded" />}
        />
      }
      topContent={
        <VStack gap={2}>
          <Button
            label="New chat"
            variant="secondary"
            width="100%"
            icon={<Icon icon={PlusIcon} size="sm" />}
            onClick={newChat}
          />
          <TextInput
            label="Search chats"
            type="search"
            value={search}
            onChange={(v) => setSearch(v)}
            placeholder="Search chats"
            startIcon={<Icon icon={MagnifyingGlassIcon} size="sm" />}
            isLabelHidden
          />
        </VStack>
      }
      footer={
        <VStack gap={0}>
          <HStack gap={2} vAlign="center">
            <Badge
              label={demo ? 'Preview' : 'Connected'}
              variant={demo ? 'warning' : 'success'}
            />
            <Text type="supporting" color="secondary">
              {demo ? 'no server' : `${health?.tools ?? 38} tools`}
            </Text>
          </HStack>
          <Text type="supporting" color="secondary">
            {demo ? 'run `klyro web` for the real agent' : health?.cwd ?? ''}
          </Text>
        </VStack>
      }>
      {groupedSessions.length === 0 ? (
        <Text type="supporting" color="secondary">
          {search ? 'No chats match.' : 'No conversations yet — start a new chat.'}
        </Text>
      ) : (
        groupedSessions.map((g) => (
          <SideNavSection key={g.label} title={g.label}>
            {g.items.map((s) => (
              <SideNavItem
                key={s.id}
                label={s.title || s.task || 'Untitled'}
                icon={<Icon icon={ChatBubbleLeftIcon} size="sm" />}
                isSelected={sessionId === s.id}
                onClick={() => void openSession(s.id)}
                endContent={<Text type="supporting" color="secondary">{relTime(s.updatedAt)}</Text>}
                actions={
                  <Button
                    label="Delete chat"
                    variant="ghost"
                    size="sm"
                    icon={<Icon icon={TrashIcon} size="sm" />}
                    isIconOnly
                    onClick={() => void removeSession(s.id)}
                  />
                }
              />
            ))}
          </SideNavSection>
        ))
      )}
    </SideNav>
  );

  const modelSelector = (
    <Selector
      label="Model"
      isLabelHidden
      size="sm"
      variant="secondary"
      options={models.map((m) => ({value: m, label: m}))}
      value={model || null}
      onChange={(v) => {
        const next = v ?? '';
        setModel(next);
        store.set('model', next);
      }}
    />
  );
  const verifySwitch = (
    <Switch
      label="Verify & repair"
      isLabelHidden={isNarrow}
      value={verify}
      size="sm"
      onChange={(checked) => {
        setVerify(checked);
        store.set('verify', checked);
      }}
    />
  );
  const modeSelector = (
    <Selector
      label="Permission mode"
      isLabelHidden
      size="sm"
      variant="secondary"
      options={PERMISSION_MODES}
      value={mode}
      onChange={(v) => {
        const next = v ?? 'default';
        setMode(next);
        store.set('mode', next);
      }}
    />
  );
  const apiSettingsButton = (
    <Button
      label="API settings"
      variant="ghost"
      size="sm"
      icon={<Icon icon={Cog6ToothIcon} size="sm" />}
      isIconOnly
      onClick={() => setSettingsOpen(true)}
    />
  );
  const themeButton = (
    <Button
      label={`Appearance: ${themeMode}. Click to switch to ${themeMode === 'system' ? 'light' : themeMode === 'light' ? 'dark' : 'system'} mode`}
      variant="ghost"
      size="sm"
      icon={
        <Icon
          icon={
            themeMode === 'system' ? ComputerDesktopIcon : themeMode === 'dark' ? MoonIcon : SunIcon
          }
          size="sm"
        />
      }
      isIconOnly
      onClick={onToggleTheme}
    />
  );

  // Responsive chrome: below md (768px) AppShell switches TopNav to its
  // mobile bar, which only shows heading + endContent + auto toggle.
  // startContent (model + permission selectors) moves into the drawer
  // there, so keep the mobile-visible end cluster lean: icon-only Switch
  // (label hidden only when narrow) + the two icon buttons. On desktop the
  // labelled Switch stays in endContent. Everything in endContent is
  // always shown; startContent is drawer-only on phones.
  const topNav = (
    <TopNav
      label="Klyro"
      heading={<TopNavHeading heading="Klyro" subheading={health?.version ? `v${health.version}` : undefined} />}
      startContent={
        <>
          {modelSelector}
          {modeSelector}
        </>
      }
      endContent={
        <HStack gap={1} vAlign="center">
          {verifySwitch}
          {apiSettingsButton}
          {themeButton}
        </HStack>
      }
    />
  );

  return (
    <AppShell
      height="fill"
      variant="wash"
      sideNav={sidebar}
      topNav={topNav}
      banner={
        demo ? (
          <Banner
            status="warning"
            title="Preview mode — no Klyro server"
            description="Start it with `klyro web` and open the URL it prints. This demo runs a scripted agent so you can review the layout."
            isDismissable={false}
          />
        ) : undefined
      }
      contentPadding={0}>
        <VStack height="100%" gap={0} width="100%">
          <ChatLayout
            density="spacious"
            style={{flex: 1, minHeight: 0, width: '100%'}}
            composer={
              <VStack gap={1} width="100%">
                <ChatComposer
                  value={draft}
                  onChange={setDraft}
                  onSubmit={(value) => void onSend(value)}
                  onStop={() => void onStop()}
                  isStopShown={running}
                  placeholder="Message Klyro — describe a coding task…"
                  input={
                    <ChatComposerInput
                      handleRef={composerInputRef}
                      maxRows={8}
                      hasHistory
                    />
                  }
                  footerActions={
                    <Text type="supporting" color="secondary">
                      {running ? 'Klyro is working… you can stop the run anytime' : 'Enter to send · Shift+Enter for a new line'}
                    </Text>
                  }
                />
                <HStack hAlign="center" width="100%">
                  <Text type="supporting" color="secondary">
                    Klyro runs tools on this machine and verifies its work — review changes before committing.
                  </Text>
                </HStack>
              </VStack>
            }>
            <ChatMessageList
              isStreaming={running}
              emptyState={
                messages.length === 0 ? (
                  <VStack gap={3} align="center">
                    <Heading level={1}>What can I help you build?</Heading>
                    <Text type="body" color="secondary">
                      Klyro reads your repo, edits files, runs commands, and verifies the result — right here in the browser.
                    </Text>
                    <HStack gap={2} wrap="wrap" hAlign="center">
                      {suggestions.map(([title, sub]) => (
                        <ClickableCard
                          key={title}
                          label={title}
                          variant="default"
                          elevation="low"
                          padding={3}
                          width={280}
                          onClick={() => {
                            setDraft(`${title} — ${sub}`);
                            composerInputRef.current?.focus();
                          }}>
                          <VStack gap={0}>
                            <Text type="label" weight="semibold">
                              {title}
                            </Text>
                            <Text type="supporting" color="secondary">
                              {sub}
                            </Text>
                          </VStack>
                        </ClickableCard>
                      ))}
                    </HStack>
                  </VStack>
                ) : undefined
              }>
              {messages.length === 0 ? null : (
                <>
                  <ChatSystemMessage variant="divider">Conversation</ChatSystemMessage>
                  {messages.map((m) =>
                    m.role === 'user' ? (
                      <ChatMessage key={m.id} sender="user">
                        <ChatMessageBubble
                          metadata={
                            <ChatMessageMetadata
                              timestamp={new Date(m.ts).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})}
                            />
                          }>
                          {m.text}
                        </ChatMessageBubble>
                      </ChatMessage>
                    ) : (
                      <ChatMessage key={m.id} sender="assistant" avatar={<Avatar name="Klyro" size="md" shape="rounded" />}>
                        {m.thinking ? (
                          <Collapsible
                            defaultIsOpen={running}
                            trigger={
                              <Text type="label" color="secondary">
                                {running ? 'Thinking…' : 'Thought process'}
                              </Text>
                            }>
                            <Text type="body" color="secondary">
                              {m.thinking}
                            </Text>
                          </Collapsible>
                        ) : null}
                        {m.tools && m.tools.length > 0 ? (
                          <ChatToolCalls
                            defaultIsExpanded={false}
                            calls={m.tools.map<ChatToolCallItem>((t) => ({
                              key: t.id,
                              name: t.name,
                              target: t.summary || toolTarget(t.name, t.input) || undefined,
                              status: toolStatus(t.state),
                              duration: t.durationMs != null ? `${t.durationMs}ms` : undefined,
                              errorMessage: t.state === 'err' ? (typeof t.output === 'string' ? t.output : JSON.stringify(t.output ?? 'Failed')) : undefined,
                              resultDetail:
                                t.output !== undefined && t.output !== null && t.output !== '' ? (
                                  <CodeBlock
                                    code={typeof t.output === 'string' ? t.output : JSON.stringify(t.output, null, 2)}
                                    language="plaintext"
                                    hasCopyButton
                                    size="sm"
                                  />
                                ) : t.input !== undefined ? (
                                  <CodeBlock
                                    code={typeof t.input === 'string' ? t.input : JSON.stringify(t.input, null, 2)}
                                    language="json"
                                    hasCopyButton
                                    size="sm"
                                  />
                                ) : undefined,
                            }))}
                          />
                        ) : null}
                        {m.notes?.map((n, i) => (
                          <ChatSystemMessage key={i}>{n.text}</ChatSystemMessage>
                        ))}
                        {m.text ? (
                          <ChatMessageBubble variant="ghost">
                            <Markdown density="compact" isStreaming={running}>
                              {m.text}
                            </Markdown>
                          </ChatMessageBubble>
                        ) : null}
                        {m.meta ? (
                          <ChatMessageMetadata timestamp={new Date(m.ts).toLocaleTimeString([], {hour: '2-digit', minute: '2-digit'})} footer={m.meta} />
                        ) : null}
                      </ChatMessage>
                    ),
                  )}
                </>
              )}
            </ChatMessageList>
          </ChatLayout>
        </VStack>

      {/* Approval dialog */}
      <Dialog
        isOpen={pendingApproval !== null}
        onOpenChange={(open) => {
          if (!open) resolveApproval('deny');
        }}
        purpose="required"
        width={520}>
        <DialogHeader
          title="Approve tool call"
          subtitle={pendingApproval?.reason || (pendingApproval ? `${pendingApproval.toolName} needs your approval.` : '')}
        />
        <VStack gap={3}>
          {pendingApproval?.summary ? (
            <CodeBlock code={pendingApproval.summary} language="plaintext" hasCopyButton={false} size="sm" />
          ) : null}
          <HStack gap={2} align="end">
            <StackItem size="fill" />
            <Button label="Deny" variant="destructive" onClick={() => resolveApproval('deny')} />
            <Button label="Allow & remember" variant="secondary" onClick={() => resolveApproval('always')} />
            <Button label="Allow once" variant="primary" onClick={() => resolveApproval('allow')} />
          </HStack>
        </VStack>
      </Dialog>

      <SettingsDialog
        isOpen={settingsOpen}
        onOpenChange={setSettingsOpen}
        settings={settings}
        demo={demo}
        onSaved={(s) => {
          setSettings(s);
          setModel(s.model);
          store.set('model', s.model);
          setModels((prev) => (prev.includes(s.model) ? prev : [s.model, ...prev]));
          toast('API settings saved');
        }}
        toast={toast}
      />
    </AppShell>
  );
}

/* ---------------- API settings ---------------- */

function SettingsDialog({
  isOpen,
  onOpenChange,
  settings,
  demo,
  onSaved,
  toast,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  settings: ProviderSettings | null;
  demo: boolean;
  onSaved: (s: ProviderSettings) => void;
  toast: (body: string, type?: 'info' | 'error') => void;
}) {
  const [provider, setProvider] = useState('openai');
  const [baseUrl, setBaseUrl] = useState('');
  const [apiKey, setApiKey] = useState('');
  const [model, setModel] = useState('');
  const [fetchedModels, setFetchedModels] = useState<string[]>([]);
  const [status, setStatus] = useState<{kind: 'ok' | 'err' | 'info'; text: string} | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!isOpen) return;
    if (demo) {
      setProvider('openai');
      setBaseUrl('https://api.groq.com/openai/v1');
      setModel('openai/gpt-oss-20b');
      setApiKey('');
      setStatus({kind: 'err', text: 'Preview only — run `klyro web` to save real settings.'});
      return;
    }
    setStatus(null);
    // Pre-fill immediately from the already-known settings (boot fetch),
    // then refresh from the server — fields are never left blank while
    // the request is in flight.
    if (settings) {
      setProvider(settings.provider);
      setBaseUrl(settings.baseUrl);
      setModel(settings.model);
      setApiKey('');
    }
    void fetchSettings().then((s) => {
      if (!s) return;
      setProvider(s.provider);
      setBaseUrl(s.baseUrl);
      setModel(s.model);
      setApiKey('');
    });
    // Only re-seed when the dialog opens, not on every parent re-render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isOpen, demo]);

  const applyPreset = (p: (typeof PROVIDER_PRESETS)[number]) => {
    setProvider(p.provider);
    setBaseUrl(p.baseUrl);
    setModel(p.model);
    setStatus({kind: 'info', text: `${p.label} preset loaded — add your key, then Save.`});
  };

  const onFetchModels = async () => {
    if (demo) {
      setStatus({kind: 'err', text: 'Preview only — run `klyro web` to fetch real models.'});
      return;
    }
    setStatus({kind: 'info', text: 'Fetching models…'});
    try {
      const list = await fetchModels({provider, baseUrl: baseUrl.trim(), apiKey: apiKey.trim()});
      setFetchedModels(list);
      setStatus(
        list.length
          ? {kind: 'ok', text: `${list.length} models loaded from the endpoint.`}
          : {kind: 'err', text: 'No models returned — type one manually.'},
      );
    } catch (err) {
      setStatus({kind: 'err', text: err instanceof Error ? err.message : 'Could not fetch models'});
    }
  };

  const onSave = async () => {
    if (demo) {
      setStatus({kind: 'err', text: 'Preview only — run `klyro web` to save real settings.'});
      return;
    }
    setSaving(true);
    setStatus({kind: 'info', text: 'Saving…'});
    try {
      const saved = await saveSettings({provider, baseUrl: baseUrl.trim(), apiKey: apiKey.trim(), model: model.trim()});
      onSaved(saved);
      setStatus({kind: 'ok', text: `Saved ✓ — new chats will use ${saved.model}.`});
      setTimeout(() => onOpenChange(false), 700);
    } catch (err) {
      setStatus({kind: 'err', text: err instanceof Error ? err.message : 'Could not save settings'});
    } finally {
      setSaving(false);
    }
  };

  const modelOptions = useMemo(() => {
    const all = [...new Set([...fetchedModels, model].filter(Boolean))];
    return all.map((m) => ({value: m, label: m}));
  }, [fetchedModels, model]);

  return (
    <Dialog
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      purpose="form"
      width="min(560px, calc(100dvw - 2rem))"
      maxHeight="calc(100dvh - 2rem)">
      <DialogHeader
        title="API settings"
        subtitle="Saved to ~/.klyro/settings.json (0600) — the CLI uses the same values. Leave the key blank to keep the saved one."
        onOpenChange={onOpenChange}
      />
      <VStack gap={2} style={{maxHeight: 'calc(100dvh - 10rem)', overflowY: 'auto'}}>
        <HStack gap={2} wrap="wrap">
          {PROVIDER_PRESETS.map((p) => (
            <Button key={p.label} label={p.label} variant="secondary" size="sm" onClick={() => applyPreset(p)} />
          ))}
        </HStack>
        <Selector
          label="Provider"
          options={[
            {value: 'openai', label: 'OpenAI-compatible'},
            {value: 'anthropic', label: 'Anthropic'},
          ]}
          value={provider}
          onChange={(v) => setProvider(v ?? 'openai')}
        />
        <TextInput
          label="Base URL"
          value={baseUrl}
          onChange={(v) => setBaseUrl(v)}
          placeholder="https://api.groq.com/openai/v1"
          description="e.g. Groq, OpenRouter, Ollama (http://localhost:11434/v1), or your own endpoint."
        />
        <TextInput
          label="API key"
          type="password"
          value={apiKey}
          onChange={(v) => setApiKey(v)}
          placeholder="sk-…"
          description={
            settings?.hasApiKey
              ? `Saved: ${settings.apiKeyMasked}. Blank keeps the saved key.`
              : 'Blank keeps the saved key. Local servers (Ollama etc.) usually need none.'
          }
        />
        <HStack gap={2} vAlign="end">
          <StackItem size="fill">
            <Selector
              label="Model"
              options={modelOptions}
              value={model || null}
              onChange={(v) => setModel(v ?? '')}
              placeholder="openai/gpt-oss-20b"
              hasSearch
            />
          </StackItem>
          <Button label="Fetch models" variant="secondary" onClick={() => void onFetchModels()} />
        </HStack>
        <TextInput
          label="Model ID (custom)"
          value={model}
          onChange={(v) => setModel(v)}
          placeholder="type any model id"
          description="Pick from the endpoint’s list above, or type any model id here."
        />
        {status ? (
          <Banner
            status={status.kind === 'err' ? 'error' : status.kind === 'ok' ? 'success' : 'info'}
            title={status.text}
            isDismissable={false}
          />
        ) : null}
        <HStack gap={2} align="end">
          <StackItem size="fill" />
          <Button label="Cancel" variant="ghost" onClick={() => onOpenChange(false)} />
          <Button
            label="Save settings"
            variant="primary"
            isLoading={saving}
            onClick={() => void onSave()}
          />
        </HStack>
        <span hidden>{TOKEN ? 'token' : ''}</span>
      </VStack>
    </Dialog>
  );
}

function Root() {
  const [mode, setMode] = useState<ThemeMode>(() => store.get('themeMode', 'system'));
  useEffect(() => {
    const t = store.get<ThemeMode>('themeMode', 'system');
    setMode(t);
  }, []);
  return (
    <Theme theme={themes[defaultThemeSlug]} mode={mode === 'system' ? 'system' : mode}>
      <App />
      <span hidden data-theme-mode={mode} />
    </Theme>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
