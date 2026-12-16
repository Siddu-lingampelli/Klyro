/**
 * ProviderAdapter — a normalized streaming chat-completion interface
 * that the agent runtime consumes.
 *
 * Implementations:
 *   - httpChatAdapter (default): OpenAI-compatible /v1/chat/completions
 *     with tool calls. Works against api.openai.com, Ollama, LM Studio,
 *     vLLM, llama.cpp, and any compatible proxy.
 *
 * The adapter exposes a single async generator of StreamEvents so the
 * runtime loop sees one shape regardless of provider quirks.
 */

import { z } from 'zod';
import type { Message, ToolUseBlock } from './message.js';
import { redact } from '../policy/secret-redactor.js';
import { estimateTokens } from '../context/tokenizer.js';
import { proxiedFetch } from '../shared/proxy.js';

export type StreamEvent =
  | { kind: 'text_delta'; text: string }
  | { kind: 'thinking_delta'; text: string }
  | { kind: 'message_start'; id?: string; model?: string }
  // Usage carries provider-reported token counts. cacheRead/cacheWrite are
  // Anthropic prompt-caching counters (cache_read_input_tokens /
  // cache_creation_input_tokens): informational only — cost computation uses
  // input/output and intentionally ignores them (cached tokens bill at
  // provider-specific discounted rates we don't model; see runtime.ts).
  | { kind: 'message_end'; finishReason?: string; usage?: { input: number; output: number; cacheRead?: number; cacheWrite?: number } }
  | { kind: 'tool_call_start'; id: string; name: string }
  | { kind: 'tool_call_delta'; id: string; argsJson: string }
  | { kind: 'tool_call_end'; id: string }
  | { kind: 'error'; code: string; message: string; retryable: boolean; status?: string; retryAfterMs?: number };

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: unknown; // JSON Schema object
}

export interface CallRequest {
  model: string;
  system?: string;
  /**
   * Volatile prompt suffix (Level-7 runtime telemetry). Adapters keep it
   * out of the cacheable prefix: Anthropic sends the array system form
   * (breakpoint on the stable part), OpenAI appends it with a separator.
   */
  systemSuffix?: string;
  messages: Message[];
  tools: ToolDefinition[];
  maxTokens?: number;
  temperature?: number;
  /** Reasoning effort for reasoning models ( OpenAI `reasoning_effort` ); adapters that lack the concept ignore it. */
  reasoningEffort?: 'low' | 'medium' | 'high';
  signal?: AbortSignal;
}

export interface ProviderAdapter {
  readonly id: string;
  stream(req: CallRequest): AsyncIterable<StreamEvent>;
  /** Optional capability discovery: model ids (2.1). Absent = unknown, use configured ids. Contract: never throws; [] when unavailable. */
  listModels?(): Promise<string[]>;
  /** Optional local token estimate (2.1). Absent = caller estimates. */
  countTokens?(text: string): number | Promise<number>;
}

// --- OpenAI-compatible chat-completions adapter ---

export interface HttpAdapterOptions {
  baseURL: string;
  apiKey: string;
  /** Per-request timeout in ms. */
  timeoutMs?: number;
  /** Override fetch (e.g. for tests). */
  fetchImpl?: typeof fetch;
}

const DEFAULT_TIMEOUT_MS = 120_000;

/**
 * Parse a `Retry-After` response header value into milliseconds.
 * Returns undefined when absent or unparseable. Handles both forms:
 * delay-seconds ("120") and HTTP-date ("Wed, 21 Oct 2015 07:28:00 GMT",
 * clamped at 0 when the date is in the past).
 */
export function parseRetryAfterMs(value: string | null | undefined): number | undefined {
  if (value == null) return undefined;
  const v = value.trim();
  if (!v) return undefined;
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const t = Date.parse(v);
  if (!Number.isNaN(t)) return Math.max(0, t - Date.now());
  return undefined;
}

/** Convert a Zod schema to a permissive JSON Schema object for tool defs. */
export function zodToJsonSchema(schema: z.ZodType<unknown>): Record<string, unknown> {
  // We keep this simple: zod's own _def is enough to give the model a
  // shape. A full conversion library isn't needed for MVP — most tool
  // inputs are flat objects with primitive types.
  const def = (schema as unknown as { _def?: unknown })._def as
    | { typeName?: string; schema?: { _def?: unknown }; shape?: () => Record<string, z.ZodType<unknown>> }
    | undefined;
  if (!def) return { type: 'object', properties: {}, additionalProperties: false };
  if (def.typeName === 'ZodObject' && def.shape) {
    const props: Record<string, unknown> = {};
    const required: string[] = [];
    for (const [k, v] of Object.entries(def.shape())) {
      props[k] = zodFieldSchema(v);
      if (!v.isOptional()) required.push(k);
    }
    const out: Record<string, unknown> = { type: 'object', properties: props };
    if (required.length) out.required = required;
    out.additionalProperties = false;
    return out;
  }
  return { type: 'object', properties: {}, additionalProperties: false };
}

function zodFieldSchema(s: z.ZodType<unknown>): Record<string, unknown> {
  const def = (s as unknown as { _def?: { typeName?: string; innerType?: z.ZodType<unknown>; options?: z.ZodType<unknown>[]; value?: unknown } })._def;
  const name = def?.typeName;
  switch (name) {
    case 'ZodString':
      return { type: 'string' };
    case 'ZodNumber':
      return { type: 'number' };
    case 'ZodBoolean':
      return { type: 'boolean' };
    case 'ZodArray': {
      const inner = def?.innerType;
      return { type: 'array', items: inner ? zodFieldSchema(inner) : { type: 'string' } };
    }
    case 'ZodOptional':
    case 'ZodNullable':
    case 'ZodDefault': {
      const inner = def?.innerType;
      return inner ? zodFieldSchema(inner) : { type: 'string' };
    }
    case 'ZodEnum': {
      const values = (s as unknown as { _def: { values: readonly string[] } })._def.values;
      return { type: 'string', enum: [...values] };
    }
    case 'ZodNativeEnum': {
      const vals = Object.values((s as unknown as { _def: { values: Record<string, unknown> } })._def.values);
      return { enum: [...vals] };
    }
    case 'ZodLiteral': {
      const v = def?.value;
      return { enum: [v], type: typeof v === 'string' ? 'string' : typeof v === 'number' ? 'number' : 'boolean' };
    }
    case 'ZodUnion':
    case 'ZodDiscriminatedUnion': {
      const opts = (def as unknown as { options?: z.ZodType<unknown>[] }).options ?? [];
      return { anyOf: opts.map((o) => zodFieldSchema(o)) };
    }
    case 'ZodIntersection': {
      const parts = [def?.innerType].filter(Boolean) as z.ZodType<unknown>[];
      return { allOf: parts.map((p) => zodFieldSchema(p)) };
    }
    case 'ZodObject':
      return zodToJsonSchema(s);
    default:
      return { type: 'string' };
  }
}

interface ChatCompletionsRequest {
  model: string;
  messages: Array<{ role: string; content?: string; tool_calls?: unknown[]; tool_call_id?: string; name?: string }>;
  tools?: Array<{ type: 'function'; function: { name: string; description: string; parameters: unknown } }>;
  max_tokens?: number;
  temperature?: number;
  reasoning_effort?: 'low' | 'medium' | 'high';
  stream: true;
}

interface ChatCompletionsChunk {
  id: string;
  model: string;
  choices: Array<{
    index: number;
    delta: {
      role?: string;
      content?: string;
      tool_calls?: Array<{ index: number; id?: string; type?: 'function'; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason?: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

/**
 * Build the OpenAI-compatible request body from our normalized CallRequest.
 * Exported for testing.
 */
export function buildChatCompletionsBody(req: CallRequest): ChatCompletionsRequest {
  const messages: ChatCompletionsRequest['messages'] = [];
  // OpenAI has no system array form: the volatile suffix rides along as a
  // plain concatenation (behavior-preserving when absent).
  if (req.system) messages.push({ role: 'system', content: req.systemSuffix ? `${req.system}\n\n${req.systemSuffix}` : req.system });
  else if (req.systemSuffix) messages.push({ role: 'system', content: req.systemSuffix });
  for (const m of req.messages) {
    if (m.role === 'assistant') {
      const text = m.content.filter((b) => b.kind === 'text').map((b) => (b as { text: string }).text).join('');
      const tcs = m.content
        .filter((b) => b.kind === 'tool_use')
        .map((b) => {
          const tb = b as ToolUseBlock;
          return {
            id: tb.id,
            type: 'function' as const,
            function: { name: tb.name, arguments: JSON.stringify(tb.input) },
          };
        });
      const msg: ChatCompletionsRequest['messages'][number] = { role: 'assistant' };
      if (text) msg.content = text;
      if (tcs.length) msg.tool_calls = tcs;
      messages.push(msg);
    } else if (m.role === 'tool') {
      for (const b of m.content) {
        if (b.kind === 'tool_result') {
          const tr = b as { toolCallId: string; name: string; output: unknown; isError?: boolean };
          messages.push({
            role: 'tool',
            tool_call_id: tr.toolCallId,
            name: tr.name,
            content: typeof tr.output === 'string' ? tr.output : JSON.stringify(tr.output ?? ''),
          });
        }
      }
    } else if (m.role === 'user') {
      const text = m.content.filter((b) => b.kind === 'text').map((b) => (b as { text: string }).text).join('');
      messages.push({ role: 'user', content: text });
    }
  }
  const body: ChatCompletionsRequest = { model: req.model, messages, stream: true };
  if (req.maxTokens) body.max_tokens = req.maxTokens;
  if (typeof req.temperature === 'number') body.temperature = req.temperature;
  if (req.reasoningEffort) body.reasoning_effort = req.reasoningEffort;
  if (req.tools.length) {
    body.tools = req.tools.map((t) => ({
      type: 'function' as const,
      function: { name: t.name, description: t.description, parameters: t.inputSchema },
    }));
  }
  return body;
}

export function httpChatAdapter(opts: HttpAdapterOptions): ProviderAdapter {
  const fetchImpl = opts.fetchImpl ?? proxiedFetch;
  const url = `${opts.baseURL.replace(/\/+$/, '')}/chat/completions`;
  return {
    id: 'http-chat',
    stream(req: CallRequest): AsyncIterable<StreamEvent> {
      return streamChatCompletions(url, opts, req, fetchImpl);
    },
    // 2.1 — capability discovery: list model ids via OpenAI /models.
    // Contract (parity with the Anthropic adapter): NEVER throws — returns
    // [] whenever the endpoint is unavailable / errors / has no usable ids,
    // and callers fall back to configured model ids. Upstream bodies are
    // NEVER surfaced in errors.
    async listModels(): Promise<string[]> {
      try {
        const url = `${opts.baseURL.replace(/\/+$/, '')}/models`;
        const res = await fetchImpl(url, {
          headers: opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {},
        });
        if (!res.ok) return [];
        const json = (await res.json()) as {
          data?: Array<{ id?: unknown; name?: unknown; model?: unknown } | string>;
          models?: Array<{ id?: unknown; name?: unknown; model?: unknown } | string>;
        };
        const entries = Array.isArray(json.data) ? json.data : Array.isArray(json.models) ? json.models : [];
        const ids = entries.map((entry) => {
          if (typeof entry === 'string') return entry.trim();
          if (!entry || typeof entry !== 'object') return '';
          for (const key of ['id', 'name', 'model'] as const) {
            const value = entry[key];
            if (typeof value === 'string' && value.trim()) return value.trim();
          }
          return '';
        }).filter(Boolean);
        return [...new Set(ids)];
      } catch {
        return [];
      }
    },
    countTokens(text: string): number {
      return estimateTokens(text);
    },
  };
}

async function* streamChatCompletions(
  url: string,
  opts: HttpAdapterOptions,
  req: CallRequest,
  fetchImpl: typeof fetch,
): AsyncIterable<StreamEvent> {
  const body = buildChatCompletionsBody(req);
  const ac = new AbortController();
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const timer = setTimeout(() => ac.abort(new Error(`request timed out after ${timeoutMs}ms`)), timeoutMs);
  const onAbort = () => ac.abort(req.signal?.reason);
  req.signal?.addEventListener('abort', onAbort);
  let res: Response;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(opts.apiKey ? { Authorization: `Bearer ${opts.apiKey}` } : {}),
      },
      body: JSON.stringify(body),
      signal: ac.signal,
    });
  } catch (err) {
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', onAbort);
    const msg = err instanceof Error ? err.message : String(err);
    yield { kind: 'error', code: 'NETWORK', message: msg, retryable: true };
    return;
  }
  if (!res.ok || !res.body) {
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', onAbort);
    const rawErr = await res.text().catch(() => '');
    const errText = redact(rawErr).slice(0, 500);
    // Context overflow is a client-side budget problem, not a transient
    // failure: surface a dedicated code (never retryable here — the runtime
    // owns the compress-and-retry recovery) so callers can distinguish it
    // from 429/5xx backoff cases.
    const isOverflow = res.status === 413 || /request_too_large|too_large|prompt_too_long|context_length|maximum context length/i.test(rawErr);
    // Transient statuses: 5xx, 429 (rate limit), 408 (request timeout),
    // 409/425 (conflict / too early — common from OpenAI-compatible proxies
    // and load balancers). Everything else is terminal for this adapter.
    const retryable = !isOverflow && (res.status >= 500 || res.status === 429 || res.status === 408 || res.status === 409 || res.status === 425);
    const retryAfterMs = retryable ? parseRetryAfterMs(res.headers?.get('retry-after')) : undefined;
    yield {
      kind: 'error',
      code: isOverflow ? 'REQUEST_TOO_LARGE' : `HTTP_${res.status}`,
      message: `provider returned ${res.status}: ${errText}`,
      retryable,
      status: String(res.status),
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
    return;
  }
  yield { kind: 'message_start' };
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  // Per-block assembly keyed by stream index. Later deltas may omit id and
  // name, so the index — not the id — is the source of truth for fragment
  // routing. Fragments arriving before identity are held, not dropped.
  interface OpenAIToolBlock { id?: string; name?: string; argsJson: string; started: boolean; ended: boolean }
  const blocks = new Map<number, OpenAIToolBlock>();
  let pendingUsage: { input: number; output: number } | undefined;
  // Canonical contract: exactly one terminal event per stream.
  let terminalEmitted = false;
  function* emitTerminal(finishReason?: string, usage?: { input: number; output: number }): Generator<StreamEvent> {
    if (terminalEmitted) return;
    terminalEmitted = true;
    for (const b of blocks.values()) {
      if (b.started && !b.ended && b.id) {
        b.ended = true;
        yield { kind: 'tool_call_end', id: b.id };
      }
    }
    // Fragments that never gained an identity are surfaced as incomplete
    // calls (the runtime turns them into structured errors) — never dropped.
    let incomplete = 0;
    for (const b of blocks.values()) {
      if (!b.started && (b.argsJson || b.id || b.name)) {
        const id = b.id ?? `incomplete_${incomplete++}`;
        yield { kind: 'tool_call_start', id, name: b.name ?? 'unknown' };
        if (b.argsJson) yield { kind: 'tool_call_delta', id, argsJson: b.argsJson };
        yield { kind: 'tool_call_end', id };
        b.started = true;
        b.ended = true;
      }
    }
    const end: StreamEvent = { kind: 'message_end' };
    if (finishReason) end.finishReason = finishReason;
    if (usage) end.usage = usage;
    yield end;
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      // SSE spec: CRLF/CR line endings normalize to LF. Without this a
      // CRLF stream never contains '\n\n', so no event boundary splits
      // and the stream stalls to timeout.
      if (buf.includes('\r')) buf = buf.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      // SSE: events separated by \n\n
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const event = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of event.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') {
            yield* emitTerminal(undefined, pendingUsage);
            return;
          }
          let chunk: ChatCompletionsChunk;
          try {
            chunk = JSON.parse(data);
          } catch {
            continue;
          }
          // Capture usage even when finish_reason is null (Ollama/vLLM style)
          if (chunk.usage) {
            pendingUsage = { input: chunk.usage.prompt_tokens, output: chunk.usage.completion_tokens };
          }
          for (const choice of chunk.choices) {
            // Handle multiple possible content fields for compat (OpenAI, Ollama, OpenRouter gemini, etc.)
            const delta: unknown = choice.delta as unknown;
            const text =
              (delta as { content?: string })?.content ??
              (delta as { text?: string })?.text ??
              (choice as unknown as { message?: { content?: string } })?.message?.content ??
              (choice as unknown as { delta?: { text?: string } })?.delta?.text;
            if (typeof text === 'string' && text) {
              yield { kind: 'text_delta', text };
            }
            // Reasoning channel (DeepSeek-R1 / OpenRouter / vLLM et al. send
            // `reasoning_content`; some proxies use `reasoning`). Shown dimmed
            // while working, discarded when the answer completes.
            const thinking =
              (delta as { reasoning_content?: string })?.reasoning_content ??
              (delta as { reasoning?: string })?.reasoning;
            if (typeof thinking === 'string' && thinking) {
              yield { kind: 'thinking_delta', text: thinking };
            }
            for (const tc of choice.delta.tool_calls ?? []) {
              let b = blocks.get(tc.index);
              if (!b) {
                b = { argsJson: '', started: false, ended: false };
                blocks.set(tc.index, b);
              }
              if (tc.id) b.id = tc.id;
              if (tc.function?.name) b.name = tc.function.name;
              const newArgs = tc.function?.arguments;
              if (newArgs) b.argsJson += newArgs;
              if (b.id && b.name && !b.started) {
                // Identity arrived (possibly after earlier fragments). Emit
                // start, then flush any accumulated args as one delta.
                b.started = true;
                yield { kind: 'tool_call_start', id: b.id, name: b.name };
                if (b.argsJson) yield { kind: 'tool_call_delta', id: b.id, argsJson: b.argsJson };
              } else if (b.started && b.id && newArgs) {
                yield { kind: 'tool_call_delta', id: b.id, argsJson: newArgs };
              }
            }
            if (choice.finish_reason) {
              const usage = pendingUsage ?? (chunk.usage
                ? { input: chunk.usage.prompt_tokens, output: chunk.usage.completion_tokens }
                : undefined);
              pendingUsage = undefined;
              yield* emitTerminal(choice.finish_reason, usage);
            }
          }
        }
      }
    }
    yield* emitTerminal(undefined, pendingUsage);
  } catch (err) {
    if (!terminalEmitted) {
      const msg = err instanceof Error ? err.message : String(err);
      // A caller-initiated abort (user Ctrl-C) is not a provider failure and
      // must never be retried or fail over — surface it as its own terminal
      // code so the runtime can report `aborted` rather than `no_final`.
      if (req.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
        yield { kind: 'error', code: 'ABORTED', message: msg, retryable: false };
      } else {
        yield { kind: 'error', code: 'STREAM', message: msg, retryable: true };
      }
    }
  } finally {
    clearTimeout(timer);
    req.signal?.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}
