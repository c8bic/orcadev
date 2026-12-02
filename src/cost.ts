// cost.ts -- token and money meter (TT-34).
//
// Users punish opaque token burn, so every step reports what it cost. Prices
// come from settings: model ids move faster than this file, and a wrong hard
// coded price is worse than no price at all. When a model has no price we show
// tokens and "?" for money instead of inventing a number.

export interface ModelPrice {
  /** USD per 1M input tokens. */
  input: number;
  /** USD per 1M output tokens. */
  output: number;
  /** Optional: USD per 1M cache read tokens (defaults to input / 10). */
  cacheRead?: number;
  /** Optional: USD per 1M cache write tokens (defaults to input * 1.25). */
  cacheWrite?: number;
}

export type PriceTable = Record<string, ModelPrice>;

export interface Usage {
  input_tokens?: number;
  output_tokens?: number;
  cache_read_input_tokens?: number;
  cache_creation_input_tokens?: number;
}

export interface TurnCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  usd?: number;
  model: string;
}

export interface Totals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  usd: number;
  /** True once any step had an unknown price, so the total is a lower bound. */
  partial: boolean;
  turns: number;
}

function num(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Finds a price: exact model id first, then the longest matching pattern
 * (a prefix or a substring, so "claude-sonnet-" works for every sonnet point
 * release). Returns undefined when the table says nothing about this model.
 */
export function resolvePrice(model: string, table: PriceTable | undefined): ModelPrice | undefined {
  if (!table || !model) return undefined;
  if (table[model]) return table[model];

  let bestKey = '';
  for (const key of Object.keys(table)) {
    if (!key || key === '*' || key.length > model.length) continue;
    if (model.toLowerCase().includes(key.toLowerCase()) && key.length > bestKey.length) bestKey = key;
  }
  if (bestKey) return table[bestKey];
  return table['*'];
}

/** Normalises a raw settings object into a price table, ignoring junk. */
export function parsePrices(raw: unknown): { table: PriceTable; errors: string[] } {
  const errors: string[] = [];
  const table: PriceTable = {};
  if (raw === undefined || raw === null) return { table, errors };
  if (typeof raw !== 'object' || Array.isArray(raw)) return { table, errors: ['orcaDev.pricing must be an object'] };

  for (const [model, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object') {
      errors.push(`${model}: must be { "input": number, "output": number }`);
      continue;
    }
    const v = value as any;
    const input = num(v.input);
    const output = num(v.output);
    if (!input && !output) {
      errors.push(`${model}: input and output prices are missing`);
      continue;
    }
    table[model] = {
      input,
      output,
      cacheRead: v.cacheRead === undefined ? undefined : num(v.cacheRead),
      cacheWrite: v.cacheWrite === undefined ? undefined : num(v.cacheWrite)
    };
  }
  return { table, errors };
}

export function costOf(model: string, usage: Usage, table: PriceTable | undefined): TurnCost {
  const input = num(usage.input_tokens);
  const output = num(usage.output_tokens);
  const cacheRead = num(usage.cache_read_input_tokens);
  const cacheWrite = num(usage.cache_creation_input_tokens);
  const price = resolvePrice(model, table);
  if (!price) return { input, output, cacheRead, cacheWrite, model };

  const cacheReadPrice = price.cacheRead ?? price.input / 10;
  const cacheWritePrice = price.cacheWrite ?? price.input * 1.25;
  const usd =
    (input / 1e6) * price.input +
    (output / 1e6) * price.output +
    (cacheRead / 1e6) * cacheReadPrice +
    (cacheWrite / 1e6) * cacheWritePrice;
  return { input, output, cacheRead, cacheWrite, usd, model };
}

export class CostMeter {
  private totals: Totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, partial: false, turns: 0 };

  add(cost: TurnCost, multiplier = 1): Totals {
    const m = Number.isFinite(multiplier) && multiplier > 0 ? multiplier : 1;
    this.totals.input += cost.input * m;
    this.totals.output += cost.output * m;
    this.totals.cacheRead += cost.cacheRead * m;
    this.totals.cacheWrite += cost.cacheWrite * m;
    this.totals.turns += 1;
    if (cost.usd === undefined) this.totals.partial = true;
    else this.totals.usd += cost.usd * m;
    return this.snapshot();
  }

  snapshot(): Totals {
    return { ...this.totals };
  }

  reset(): void {
    this.totals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0, partial: false, turns: 0 };
  }
}

/** "$0.0043"; 4 decimals keeps small turns visible (TT-34 asks for 1e-4). */
export function formatUsd(usd: number): string {
  if (!Number.isFinite(usd)) return '?';
  if (usd > 0 && usd < 0.0001) return '<$0.0001';
  return `$${usd.toFixed(4)}`;
}

/** Compact token count for the status line: 1.2k, 34k, 1.1M. */
export function formatTokens(n: number): string {
  const v = Math.round(n);
  if (v < 1000) return String(v);
  if (v < 1_000_000) return `${(v / 1000).toFixed(v < 10_000 ? 1 : 0)}k`;
  return `${(v / 1_000_000).toFixed(1)}M`;
}
