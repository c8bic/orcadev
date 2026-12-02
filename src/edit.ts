// edit.ts -- exact-string editing behind edit_file and multi_edit.
// Pure functions only, so scripts/smoke.ts can exercise them without a workspace or a model.
//
// Invariants that keep the agent honest:
//   * an edit applies only when old_string matches exactly one place, unless
//     replace_all is set -- no "first match" guessing;
//   * several edits are atomic: every edit applies or none is written;
//   * a mismatch returns an actionable error instead of a silent full rewrite.
export interface EditSpec {
  oldText: string;
  newText: string;
  replaceAll?: boolean;
}

export interface AppliedEdit {
  replacements: number;
  /** True when the matcher had to normalise line endings to find the block. */
  normalisedEol: boolean;
}

const CRLF = '\r\n';

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count++;
    from = at + needle.length;
  }
}

/** Restores the file's original line endings after an LF-normalised edit. */
function withEol(text: string, eol: string): string {
  return eol === CRLF ? text.replace(/\n/g, CRLF) : text;
}

function dominantEol(source: string): string {
  const crlf = (source.match(/\r\n/g) ?? []).length;
  const lf = (source.match(/(?<!\r)\n/g) ?? []).length;
  return crlf > lf ? CRLF : '\n';
}

/**
 * Applies one edit. Errors are written for the model: they say what to do next,
 * not just what went wrong.
 */
export function applyEdit(source: string, spec: EditSpec, label = 'file'): { text: string; applied: AppliedEdit } {
  const oldText = String(spec.oldText ?? '');
  const newText = String(spec.newText ?? '');

  if (!oldText) {
    throw new Error(
      'old_string is empty. Omit old_string and send content to create or replace the whole file.'
    );
  }
  if (oldText === newText) throw new Error('old_string and new_string are identical, nothing to change.');

  const hits = countOccurrences(source, oldText);
  if (hits > 1 && !spec.replaceAll) {
    throw new Error(
      `old_string matches ${hits} places in ${label}. Add more surrounding lines so it is unique, ` +
        'or set replace_all: true to change every occurrence.'
    );
  }
  if (hits >= 1) {
    const text = spec.replaceAll ? source.split(oldText).join(newText) : source.replace(oldText, () => newText);
    return { text, applied: { replacements: hits, normalisedEol: false } };
  }

  // Second chance: the model often sends LF while the file on disk uses CRLF.
  const eol = dominantEol(source);
  const lfSource = source.replace(/\r\n/g, '\n');
  const lfOld = oldText.replace(/\r\n/g, '\n');
  const lfNew = newText.replace(/\r\n/g, '\n');
  const lfHits = countOccurrences(lfSource, lfOld);
  if (lfHits > 1 && !spec.replaceAll) {
    throw new Error(
      `old_string matches ${lfHits} places in ${label} after normalising line endings. ` +
        'Add more surrounding lines, or set replace_all: true.'
    );
  }
  if (lfHits >= 1) {
    const edited = spec.replaceAll ? lfSource.split(lfOld).join(lfNew) : lfSource.replace(lfOld, () => lfNew);
    return { text: withEol(edited, eol), applied: { replacements: lfHits, normalisedEol: true } };
  }

  const hint = closestSnippet(source, oldText);
  throw new Error(
    `old_string was not found in ${label}. It is probably stale: read the file again with read_file ` +
      'and copy the exact text (indentation and blank lines matter).' +
      (hint ? `\nClosest text in the file:\n${hint}` : '')
  );
}

/** Applies several edits to the same buffer, atomically. */
export function applyEdits(source: string, specs: EditSpec[], label = 'file'): { text: string; applied: AppliedEdit[] } {
  if (!Array.isArray(specs) || !specs.length) throw new Error('edits must be a non-empty array');
  let text = source;
  const applied: AppliedEdit[] = [];
  specs.forEach((spec, i) => {
    try {
      const res = applyEdit(text, spec, label);
      text = res.text;
      applied.push(res.applied);
    } catch (e: any) {
      throw new Error(`edit #${i + 1} failed: ${e?.message ?? String(e)}\nNo changes were written.`);
    }
  });
  return { text, applied };
}

/** Nearest block of lines to the requested text, so the model can self-correct. */
function closestSnippet(source: string, wanted: string, context = 2): string | undefined {
  const target = wanted.split(/\r?\n/)[0]?.trim() ?? '';
  if (!target) return undefined;
  const lines = source.split(/\r?\n/);
  let best = -1;
  let bestScore = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    const score = sharedPrefix(target, line) / Math.max(target.length, line.length);
    if (score > bestScore) {
      bestScore = score;
      best = i;
    }
  }
  if (best < 0 || bestScore < 0.4) return undefined;
  const from = Math.max(0, best - context);
  const to = Math.min(lines.length, best + context + 1);
  return lines
    .slice(from, to)
    .map((l, i) => `${String(from + i + 1).padStart(6)}  ${l}`)
    .join('\n');
}

function sharedPrefix(a: string, b: string): number {
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return i;
}

/** Line counts for the approval card: how big the change really is. */
export function diffStats(before: string, after: string): { added: number; removed: number; changedBytes: number } {
  const a = before.split(/\r?\n/);
  const b = after.split(/\r?\n/);
  const left = new Map<string, number>();
  for (const line of a) left.set(line, (left.get(line) ?? 0) + 1);
  let added = 0;
  for (const line of b) {
    const n = left.get(line) ?? 0;
    if (n > 0) left.set(line, n - 1);
    else added++;
  }
  let removed = 0;
  for (const n of left.values()) removed += n;
  return { added, removed, changedBytes: Math.abs(after.length - before.length) };
}

/** Unified diff, dependency-free: enough for the panel, the card and the logs. */
export function unifiedDiff(before: string, after: string, label = 'file', context = 3): string {
  if (before === after) return '';
  const ops = diffOps(before.split(/\r?\n/), after.split(/\r?\n/));
  const out: string[] = [`--- a/${label}`, `+++ b/${label}`];
  let i = 0;
  while (i < ops.length) {
    if (ops[i].kind === 'equal') {
      i++;
      continue;
    }
    const start = Math.max(0, i - context);
    let end = i;
    while (end < ops.length) {
      if (ops[end].kind !== 'equal') {
        end++;
        continue;
      }
      let quiet = 0;
      while (end + quiet < ops.length && ops[end + quiet].kind === 'equal') quiet++;
      if (quiet > context * 2 || end + quiet >= ops.length) break;
      end += quiet;
    }
    const slice = ops.slice(start, Math.min(ops.length, end + context));
    const firstA = slice.find((o) => o.kind !== 'add');
    const firstB = slice.find((o) => o.kind !== 'del');
    const aLen = slice.filter((o) => o.kind !== 'add').length;
    const bLen = slice.filter((o) => o.kind !== 'del').length;
    out.push(`@@ -${(firstA?.aIndex ?? 0) + 1},${aLen} +${(firstB?.bIndex ?? 0) + 1},${bLen} @@`);
    for (const op of slice) {
      out.push((op.kind === 'equal' ? ' ' : op.kind === 'del' ? '-' : '+') + op.text);
    }
    i = end + context;
  }
  return out.join('\n');
}

interface DiffOp {
  kind: 'equal' | 'add' | 'del';
  text: string;
  aIndex: number;
  bIndex: number;
}

/** LCS over lines, capped so a 5k-line file cannot stall the panel. */
function diffOps(a: string[], b: string[]): DiffOp[] {
  const n = a.length;
  const m = b.length;
  if (n * m > 4_000_000) return coarseOps(a, b);
  const lcs: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      ops.push({ kind: 'equal', text: a[i], aIndex: i++, bIndex: j++ });
    } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
      ops.push({ kind: 'del', text: a[i], aIndex: i++, bIndex: j });
    } else {
      ops.push({ kind: 'add', text: b[j], aIndex: i, bIndex: j++ });
    }
  }
  while (i < n) ops.push({ kind: 'del', text: a[i], aIndex: i++, bIndex: j });
  while (j < m) ops.push({ kind: 'add', text: b[j], aIndex: i, bIndex: j++ });
  return ops;
}

/** Fallback for huge files: trim the common prefix and suffix instead of an LCS. */
function coarseOps(a: string[], b: string[]): DiffOp[] {
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const ops: DiffOp[] = [];
  for (let i = 0; i < head; i++) ops.push({ kind: 'equal', text: a[i], aIndex: i, bIndex: i });
  for (let i = head; i < a.length - tail; i++) ops.push({ kind: 'del', text: a[i], aIndex: i, bIndex: head });
  for (let j = head; j < b.length - tail; j++) ops.push({ kind: 'add', text: b[j], aIndex: a.length - tail, bIndex: j });
  for (let t = tail; t > 0; t--) {
    const idx = a.length - t;
    ops.push({ kind: 'equal', text: a[idx], aIndex: idx, bIndex: b.length - t });
  }
  return ops;
}
