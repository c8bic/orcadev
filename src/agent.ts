// agent.ts -- the tool-use loop: model -> policy -> tool -> tool_result -> model.
//
// The order matters. prepareTool() decides what a call would do and builds the
// diff, then the permission policy rules on it, then the user is asked only if
// the policy says "ask", and only then does the tool run. Nothing mutates the
// workspace before all three stages agree.
//
// This file also owns the things every vendor extension gets wrong at first:
// retries with backoff, history compaction, a denial guard that stops retry
// loops, and a token/cost meter wired into the status line.
import type Anthropic from '@anthropic-ai/sdk';
import { CostMeter, PriceTable, Totals, costOf } from './cost';
import { DenialGuard, PermissionPolicy, callSignature, evaluate } from './permissions';
import { TOOLS, ToolHost, killAllProcesses, prepareTool, resetTodos } from './tools';

export interface AgentConfig {
  model: string;
  maxTokens: number;
  maxSteps: number;
  system: string;
  policy: PermissionPolicy;
  pricing?: PriceTable;
  /** Extra attempts for 429/5xx before the error reaches the user. Default 2. */
  maxRetries?: number;
}

type Emit = (msg: any) => void;

const KEEP_RECENT_MESSAGES = 6;
const COMPACT_TOOL_RESULT_AT = 4_000;
const COMPACT_TOOL_RESULT_TO = 1_200;
const MAX_HISTORY_MESSAGES = 120;

const TRANSIENT_STATUS = new Set([408, 409, 429, 500, 502, 503, 504, 529]);

function isTransient(e: any): boolean {
  const status = Number(e?.status ?? 0);
  if (TRANSIENT_STATUS.has(status)) return true;
  const text = String(e?.message ?? e?.error?.error?.message ?? '').toLowerCase();
  return /overloaded|rate limit|timeout|socket hang up|econnreset|etimedout/.test(text);
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort);
  });
}

export class Agent {
  private messages: any[] = [];
  private abort?: AbortController;
  private busy = false;
  private readonly guard = new DenialGuard(3);
  private readonly meter = new CostMeter();

  constructor(
    private readonly getClient: () => Anthropic,
    private readonly host: ToolHost,
    private readonly cfg: () => AgentConfig,
    private readonly emit: Emit
  ) {}

  get isBusy(): boolean {
    return this.busy;
  }

  get totals(): Totals {
    return this.meter.snapshot();
  }

  /** Exposed so tool hosts can abort long commands and requests on Stop. */
  get toolSignal(): AbortSignal | undefined {
    return this.abort?.signal;
  }

  get historyLength(): number {
    return this.messages.length;
  }

  reset(): void {
    this.messages = [];
    this.guard.reset();
    this.meter.reset();
    resetTodos(); // a new conversation starts with an empty plan
  }

  /** Stop means stop: abort the request, the tool, and any child process tree. */
  stop(): void {
    this.abort?.abort();
    killAllProcesses();
  }

  /** Sends a user message and runs the tool loop until the model stops asking for tools. */
  async send(text: string): Promise<void> {
    if (this.busy) {
      this.emit({ type: 'error', text: 'The agent is still working. Wait for the answer or press Stop.' });
      return;
    }
    this.busy = true;
    try {
      this.messages.push({ role: 'user', content: [{ type: 'text', text }] });
      await this.loop();
    } finally {
      this.busy = false;
      this.abort = undefined;
    }
  }

  private async loop(): Promise<void> {
    const c = this.cfg();
    for (let step = 1; step <= c.maxSteps; step++) {
      this.abort = new AbortController();
      const signal = this.abort.signal;
      this.compactHistory();

      let message: any;
      try {
        message = await this.requestWithRetry(c, signal);
      } catch (e: any) {
        if (signal.aborted) {
          this.emit({ type: 'stopped' });
          return;
        }
        this.emit({ type: 'error', text: formatError(e) });
        return;
      }

      this.messages.push({ role: 'assistant', content: message.content });

      const cost = costOf(c.model, message.usage ?? {}, c.pricing);
      const totals = this.meter.add(cost);
      this.emit({
        type: 'usage',
        step,
        usage: message.usage ?? null,
        cost: { usd: cost.usd, input: cost.input, output: cost.output },
        totals,
        stopReason: message.stop_reason
      });

      const toolUses = (message.content ?? []).filter((b: any) => b && b.type === 'tool_use');
      if (!toolUses.length) {
        this.emit({ type: 'done', stopReason: message.stop_reason, totals });
        return;
      }

      const results: any[] = [];
      for (const call of toolUses) {
        if (signal.aborted) {
          results.push({
            type: 'tool_result',
            tool_use_id: call.id,
            content: 'STOPPED by the user before this tool ran.',
            is_error: true
          });
          continue;
        }
        results.push(await this.runCall(call, c, signal));
      }

      this.messages.push({ role: 'user', content: results });
    }

    this.emit({
      type: 'error',
      text: `Step limit reached (${c.maxSteps}). Raise orcaDev.maxSteps or split the task into smaller requests.`
    });
    this.emit({ type: 'done', stopReason: 'max_steps', totals: this.meter.snapshot() });
  }

  /** Streaming request with backoff on 429/5xx; abort always wins. */
  private async requestWithRetry(c: AgentConfig, signal: AbortSignal): Promise<any> {
    const retries = Math.max(0, c.maxRetries ?? 2);
    for (let attempt = 0; ; attempt++) {
      try {
        // maxRetries: 0 -- the SDK's own retry loop would hide the retry from
        // the UI (no event) and ignore our backoff, so it is switched off per
        // request and requestWithRetry() owns the policy.
        const stream = this.getClient().messages.stream(
          {
            model: c.model,
            max_tokens: c.maxTokens,
            system: c.system,
            tools: TOOLS as any,
            messages: this.messages
          } as any,
          { signal, maxRetries: 0 }
        );
        stream.on('text', (delta: string) => this.emit({ type: 'delta', text: delta }));
        return await stream.finalMessage();
      } catch (e: any) {
        if (signal.aborted || attempt >= retries || !isTransient(e)) throw e;
        const wait = 800 * Math.pow(2, attempt);
        this.emit({ type: 'retry', attempt: attempt + 1, of: retries, waitMs: wait, reason: formatError(e) });
        await sleep(wait, signal);
        if (signal.aborted) throw e;
      }
    }
  }

  /**
   * One tool call: prepare -> policy -> (ask) -> run. Every exit path returns a
   * tool_result, because a missing result breaks the conversation for good.
   */
  private async runCall(call: any, c: AgentConfig, signal: AbortSignal): Promise<any> {
    const name = String(call?.name ?? '');
    const input = call?.input ?? {};
    const signature = callSignature(name, input);
    this.emit({ type: 'tool_start', id: call.id, name, input });

    const finish = (content: string, isError = false) => {
      this.emit({ type: 'tool_end', id: call.id, ok: !isError, text: content });
      return { type: 'tool_result', tool_use_id: call.id, content: content.slice(0, 60_000), is_error: isError };
    };

    if (this.guard.blocked(signature)) return finish(this.guard.blockMessage(signature), true);

    let prepared;
    try {
      prepared = await prepareTool(name, input, this.host);
    } catch (e: any) {
      return finish('ERROR: ' + (e?.message ?? String(e)), true);
    }

    if (prepared.approval) {
      const decision = evaluate(c.policy, name, input);
      if (decision.action === 'deny') {
        const count = this.guard.denied(signature);
        this.emit({ type: 'tool_denied', id: call.id, name, reason: decision.reason, count });
        return finish(
          `DENIED by policy: ${decision.reason}. Do not retry this call. ` +
            'Pick a different approach or ask the user what to do.',
          true
        );
      }
      if (decision.action === 'ask') {
        let answer;
        try {
          answer = await this.host.approve(prepared.approval);
        } catch (e: any) {
          return finish('ERROR: the approval prompt failed: ' + (e?.message ?? String(e)), true);
        }
        const allowed = typeof answer === 'boolean' ? answer : !!answer?.allow;
        if (!allowed) {
          const count = this.guard.denied(signature);
          const reason = typeof answer === 'object' && answer?.reason ? ` The user said: ${answer.reason}.` : '';
          this.emit({ type: 'tool_denied', id: call.id, name, reason: 'declined', count });
          return finish(
            `The user declined: ${prepared.approval.title}.${reason} Do not repeat this exact call. ` +
              'Ask what to change, or propose a different approach.',
            true
          );
        }
      } else {
        this.emit({ type: 'tool_allowed', id: call.id, name, reason: decision.reason });
      }
    }

    if (signal.aborted) return finish('STOPPED by the user before this tool ran.', true);

    try {
      return finish(await prepared.run());
    } catch (e: any) {
      if (signal.aborted) return finish('STOPPED by the user.', true);
      return finish('ERROR: ' + (e?.message ?? String(e)), true);
    }
  }

  /**
   * Keeps long sessions affordable: old tool output shrinks, the recent tail
   * stays verbatim, and the very old middle is dropped rather than resent on
   * every single step.
   */
  private compactHistory(): void {
    const keepFrom = Math.max(0, this.messages.length - KEEP_RECENT_MESSAGES);
    for (let i = 0; i < keepFrom; i++) {
      const m = this.messages[i];
      if (!m || !Array.isArray(m.content)) continue;
      for (const block of m.content) {
        const long = block?.type === 'tool_result' && typeof block.content === 'string';
        if (long && block.content.length > COMPACT_TOOL_RESULT_AT) {
          block.content =
            block.content.slice(0, COMPACT_TOOL_RESULT_TO) +
            '\n... [older tool output compacted; read the file again if you need the rest]';
        }
      }
    }
    if (this.messages.length > MAX_HISTORY_MESSAGES) {
      const keep = this.messages.slice(this.messages.length - MAX_HISTORY_MESSAGES);
      // A trimmed history must start on a plain user turn. Starting on a
      // tool_result block would reference a tool_use that was just dropped,
      // which the API rejects; starting on an assistant turn is a prefill.
      const safe = keep.findIndex(isPlainUserTurn);
      if (safe !== -1) this.messages = keep.slice(safe);
    }
  }
}

/** True for a user message the API accepts as the first message of a request. */
function isPlainUserTurn(m: any): boolean {
  if (!m || m.role !== 'user') return false;
  if (typeof m.content === 'string') return true;
  if (!Array.isArray(m.content) || !m.content.length) return false;
  return !m.content.some((b: any) => b && b.type === 'tool_result');
}

function formatError(e: any): string {
  if (!e) return 'unknown error';
  const status = e.status ? ` [HTTP ${e.status}]` : '';
  let body = '';
  if (typeof e.error === 'string') {
    body = e.error;
  } else if (e.error) {
    body = e.error?.error?.message || JSON.stringify(e.error);
  }
  const msg = body || e?.message || String(e);
  const hint =
    e.status === 429
      ? ' - rate limit reached or the provider balance is empty'
      : e.status === 401 || e.status === 403
        ? ' - check your API key (OrcaDev: Set API Key)'
        : e.status === 529 || /overloaded/i.test(String(msg))
          ? ' - the provider is overloaded, try again in a moment'
          : '';
  return `${String(msg).slice(0, 600)}${status}${hint}`;
}
