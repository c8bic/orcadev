// permissions.ts -- the permission matrix (TT-7, TT-8, TT-10, TT-12).
//
// Shape: a list of rules, each {tool, match: {arg: regex}, action}, where action
// is exactly one of "allow" | "ask" | "deny". The default is "ask": a tool that
// no rule mentions requires a confirmation. That is the anti-Cline setting --
// "not listed" must never mean "approved".
//
// Evaluation: a matching "deny" wins over any "allow", then the first matching
// "allow" applies, otherwise the default. Predictable and fail-closed.
//
// Kept free of the vscode API so scripts/smoke.ts can run the matcher cases.

export type PermissionAction = 'allow' | 'ask' | 'deny';

export interface PermissionRule {
  /** Tool name, or "*" for every tool. */
  tool: string;
  /** Argument name -> regular expression. All listed arguments must match. */
  match?: Record<string, string>;
  action: PermissionAction;
  /** Shown in the approval card and in the settings UI. */
  note?: string;
}

export interface PermissionPolicy {
  default: PermissionAction;
  rules: PermissionRule[];
}

export interface PermissionDecision {
  action: PermissionAction;
  /** Human readable reason, also fed back to the model on deny. */
  reason: string;
  ruleIndex?: number;
}

export const DEFAULT_POLICY: PermissionPolicy = { default: 'ask', rules: [] };

const ACTIONS: PermissionAction[] = ['allow', 'ask', 'deny'];
const MAX_PATTERN = 300;

/** Value handed to the matcher: scalars as-is, structures as compact JSON. */
export function matchValue(v: unknown): string {
  if (v === undefined || v === null) return '';
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

/**
 * Validates raw settings. Returns the usable rules plus one message per bad
 * rule: a typo must not silently widen permissions, and it must not break the
 * whole policy either.
 */
export function parseRules(raw: unknown): { rules: PermissionRule[]; errors: string[] } {
  const errors: string[] = [];
  if (raw === undefined || raw === null) return { rules: [], errors };
  if (!Array.isArray(raw)) return { rules: [], errors: ['orcaDev.permissions.rules must be an array'] };

  const rules: PermissionRule[] = [];
  raw.forEach((item, i) => {
    if (!item || typeof item !== 'object') {
      errors.push(`rule #${i + 1}: must be an object`);
      return;
    }
    // Every problem in a rule is reported, not just the first one, so a typo in
    // "action" is not hidden by a missing "tool" and vice versa.
    let ok = true;
    const fail = (msg: string) => {
      errors.push(`rule #${i + 1}: ${msg}`);
      ok = false;
    };

    const r = item as any;
    const tool = typeof r.tool === 'string' ? r.tool.trim() : '';
    const action = String(r.action ?? '').trim() as PermissionAction;
    if (!tool) fail('"tool" is required (use "*" for every tool)');
    if (!ACTIONS.includes(action)) fail('"action" must be one of allow, ask, deny');

    const match: Record<string, string> = {};
    if (r.match !== undefined) {
      if (!r.match || typeof r.match !== 'object' || Array.isArray(r.match)) {
        fail('"match" must be an object of {arg: regex}');
      } else {
        for (const [arg, pattern] of Object.entries(r.match)) {
          if (typeof pattern !== 'string') {
            errors.push(`rule #${i + 1}.${arg}: the pattern must be a string`);
            ok = false;
            continue;
          }
          if (pattern.length > MAX_PATTERN) {
            errors.push(`rule #${i + 1}.${arg}: the pattern is longer than ${MAX_PATTERN} chars`);
            ok = false;
            continue;
          }
          try {
            new RegExp(pattern);
          } catch (e: any) {
            errors.push(`rule #${i + 1}.${arg}: invalid regex (${e?.message ?? 'parse error'})`);
            ok = false;
            continue;
          }
          match[arg] = pattern;
        }
      }
    }
    if (!ok) return;
    rules.push({
      tool,
      match: Object.keys(match).length ? match : undefined,
      action,
      note: r.note ? String(r.note) : undefined
    });
  });
  return { rules, errors };
}

function ruleMatches(rule: PermissionRule, tool: string, input: Record<string, unknown>): boolean {
  if (rule.tool !== '*' && rule.tool !== tool) return false;
  if (!rule.match) return true;
  for (const [arg, pattern] of Object.entries(rule.match)) {
    let re: RegExp;
    try {
      re = new RegExp(pattern);
    } catch {
      return false;
    }
    if (!re.test(matchValue(input[arg]))) return false;
  }
  return true;
}

export function evaluate(policy: PermissionPolicy, tool: string, input: unknown): PermissionDecision {
  const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const rules = policy.rules ?? [];

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule.action === 'deny' && ruleMatches(rule, tool, args)) {
      return { action: 'deny', reason: rule.note || `denied by rule #${i + 1}`, ruleIndex: i };
    }
  }
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule.action === 'allow' && ruleMatches(rule, tool, args)) {
      return { action: 'allow', reason: rule.note || `allowed by rule #${i + 1}`, ruleIndex: i };
    }
  }
  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    if (rule.action === 'ask' && ruleMatches(rule, tool, args)) {
      return { action: 'ask', reason: rule.note || `rule #${i + 1} asks`, ruleIndex: i };
    }
  }
  const def = policy.default ?? 'ask';
  return { action: def, reason: def === 'ask' ? 'no rule matches this call' : `default policy is ${def}` };
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** The argument that identifies a call, used for one-click grants. */
const KEY_ARGS = ['path', 'command', 'pattern', 'url'];

export function keyArgFor(input: unknown): { arg: string; value: string } | undefined {
  const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  for (const arg of KEY_ARGS) {
    const v = args[arg];
    if (typeof v === 'string' && v.trim()) return { arg, value: v };
  }
  return undefined;
}

/** "Always allow this exact call": one argument, anchored, regex-escaped. */
export function exactRule(tool: string, arg: string, value: string): PermissionRule {
  return { tool, match: { [arg]: `^${escapeRe(value)}$` }, action: 'allow', note: `${tool}: ${arg} = ${value}` };
}

/**
 * "Allow this folder": widens a file argument to its directory, one name deep.
 * TT-12 asks for exactly one step -- file -> folder, never file -> whole tool.
 */
export function folderRule(tool: string, arg: string, value: string): PermissionRule | undefined {
  const normalised = value.replace(/\\/g, '/');
  const cut = normalised.lastIndexOf('/');
  if (cut < 0) return undefined;
  const dir = normalised.slice(0, cut + 1);
  return {
    tool,
    match: { [arg]: `^${escapeRe(dir)}[^/]+$` },
    action: 'allow',
    note: `${tool}: ${dir}`
  };
}

/** Removes volatile parts so "the same call again" is recognisable. */
export function callSignature(tool: string, input: unknown): string {
  const args = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
  const parts = Object.keys(args)
    .sort()
    .map((k) => `${k}=${matchValue(args[k])}`);
  return `${tool}(${parts.join(',')})`;
}

/**
 * Repeat guard (TT-11): after three denials of the same call the loop stops
 * letting the model retry it and tells it to change strategy instead.
 */
export class DenialGuard {
  private counts = new Map<string, number>();

  constructor(private readonly limit = 3) {}

  /** Records a denial; returns how many times this exact call was denied. */
  denied(signature: string): number {
    const n = (this.counts.get(signature) ?? 0) + 1;
    this.counts.set(signature, n);
    return n;
  }

  reset(): void {
    this.counts.clear();
  }

  blocked(signature: string): boolean {
    return (this.counts.get(signature) ?? 0) >= this.limit;
  }

  /** Message handed back to the model instead of running the tool again. */
  blockMessage(signature: string): string {
    return (
      `NOT RUN: this exact call was already denied ${this.limit} times (${signature.slice(0, 160)}). ` +
      'Do not repeat it. Say what you are trying to achieve and propose a different approach, ' +
      'or ask the user how to proceed.'
    );
  }
}
