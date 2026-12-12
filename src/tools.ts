// tools.ts -- the tool registry and their executors.
//
// Two-phase by design: prepareTool() decides what the call *would* do (builds
// the diff, checks read-before-edit, validates the URL), then the agent applies
// the permission policy, asks the user if needed, and only then calls run().
// Read-only tools have no approval stage at all, so inspection never nags.
//
// Every path goes through paths.resolveInRoot(); every socket through
// net.safeFetch(); every child process is killable as a tree.
import * as cp from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { applyEdit, applyEdits, diffStats, unifiedDiff } from './edit';
import { safeFetch } from './net';
import { PermissionRule, exactRule, folderRule, keyArgFor } from './permissions';
import { readUtf8, resolveInRoot, toRel } from './paths';

export interface DiffPreview {
  file: string;
  before: string;
  after: string;
  /** Unified diff for the panel; the editor shows before/after side by side. */
  unified?: string;
}

export interface PermissionGrantOption {
  label: string;
  rule: PermissionRule;
}

export interface ApprovalRequest {
  id: string;
  tool: string;
  title: string;
  detail: string;
  diff?: DiffPreview;
  /** One-click grants: "this call", "this folder". Never "this whole tool". */
  grants?: PermissionGrantOption[];
}

/** Boolean keeps older hosts/tests working; the object form carries a reason. */
export type ApprovalAnswer = boolean | { allow: boolean; reason?: string };

export interface ToolHost {
  root(): string;
  approve(req: ApprovalRequest): Promise<ApprovalAnswer>;
  proxy(): string | undefined;
  /** Aborted when the user presses Stop; long tools must honour it. */
  signal?(): AbortSignal | undefined;
}

export interface PreparedTool {
  /** Present when the call changes disk, runs a process or opens a socket. */
  approval?: ApprovalRequest;
  run(): Promise<string>;
}

const SKIP_DIRS = new Set([
  'node_modules', '.git', 'dist', 'out', 'build', '.next', '.venv', 'venv',
  '__pycache__', '.idea', '.vscode-test', 'coverage', '.cache'
]);

const MAX_READ_CHARS = 60_000;
const MAX_GREP_RESULTS = 200;
const MAX_GLOB_RESULTS = 500;
const MAX_FETCH_CHARS = 20_000;

// ---------- read-before-edit (TT-4) ----------

function hashText(text: string): string {
  return crypto.createHash('sha1').update(text, 'utf8').digest('hex');
}

interface ReadRecord {
  hash: string;
  mtimeMs: number;
  size: number;
}

/**
 * Remembers what the model has actually seen. An edit to a file that was never
 * read -- or that changed on disk since the read -- is refused with an
 * actionable message instead of overwriting the user's work.
 */
export class ReadTracker {
  private seen = new Map<string, ReadRecord>();

  note(abs: string, text: string): void {
    let mtimeMs = 0;
    let size = text.length;
    try {
      const st = fs.statSync(abs);
      mtimeMs = st.mtimeMs;
      size = st.size;
    } catch {
      /* a file that does not exist yet: stat is best effort */
    }
    this.seen.set(abs, { hash: hashText(text), mtimeMs, size });
  }

  forget(abs: string): void {
    this.seen.delete(abs);
  }

  clear(): void {
    this.seen.clear();
  }

  /** Throws unless this exact content was read before the edit. */
  assertFresh(abs: string, label: string, current: string): void {
    const rec = this.seen.get(abs);
    if (!rec) {
      throw new Error(
        `${label} has not been read in this session. Call read_file on ${label} first, then repeat the edit ` +
          'using the exact text you saw.'
      );
    }
    if (rec.hash !== hashText(current)) {
      throw new Error(
        `${label} changed on disk since it was read. Read it again with read_file before editing, ` +
          'so you do not overwrite someone else change.'
      );
    }
  }
}

/** One tracker per extension host; scripts reset it between cases. */
export const readTracker = new ReadTracker();

// ---------- registry (TT-1: twelve built-in tools, the vision's hard ceiling) ----------
//
// The twelve slots are the ones named in docs/VISION.md, TT-3:
//   read (read_file) · list (list_dir) · glob · grep · search (search_codebase) ·
//   edit_file · multi_edit · write (write_file) · todo_write · shell (run_command) ·
//   bash_output · fetch (web_fetch).
// A thirteenth tool needs an ADR with a measured gain, not a good idea.

export const TOOLS: any[] = [
  {
    name: 'read_file',
    description:
      'Read a UTF-8 text file from the workspace. Returns lines prefixed with 1-based line numbers. ' +
      'Use start_line/end_line for large files. Read a file before editing it: edits to unread files are refused.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root, e.g. src/index.ts' },
        start_line: { type: 'integer', description: 'Optional 1-based first line' },
        end_line: { type: 'integer', description: 'Optional 1-based last line' }
      },
      required: ['path']
    }
  },
  {
    name: 'list_dir',
    description:
      'List the files and directories under a path (node_modules, .git, dist are skipped). ' +
      'Use glob when you are looking for files by pattern instead of browsing one directory.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory relative to the workspace root; default "."' },
        depth: { type: 'integer', description: 'Recursion depth, default 2, max 5' }
      },
      required: []
    }
  },
  {
    name: 'glob',
    description:
      'Find files by path pattern. "*" matches inside one segment, "**" across folders, "?" one character: ' +
      '"src/**/*.ts", "**/*.md". Returns workspace-relative paths.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Glob relative to the workspace root, e.g. src/**/*.ts' },
        max_results: { type: 'integer', description: 'Default 200, max 500' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'grep',
    description:
      'Search file contents with a JavaScript regular expression. Returns path:line: text. ' +
      'Use search_codebase for a plain multi-word question, grep when you need a regex.',
    input_schema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'JavaScript regular expression' },
        path: { type: 'string', description: 'Directory to search, default "."' },
        glob: { type: 'string', description: 'Optional file-name substring filter, e.g. ".ts"' },
        max_results: { type: 'integer', description: 'Default 100, max 200' }
      },
      required: ['pattern']
    }
  },
  {
    name: 'search_codebase',
    description:
      'Ranked text search: give it plain words, not a regex. Scores every file by how often the words occur ' +
      '(a file name hit counts extra) and returns the best files with a few matching lines each.',
    input_schema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Words to look for, e.g. "approval policy deny"' },
        path: { type: 'string', description: 'Directory to search, default "."' },
        glob: { type: 'string', description: 'Optional file-name substring filter, e.g. ".ts"' },
        max_results: { type: 'integer', description: 'How many files to return, default 10, max 50' }
      },
      required: ['query']
    }
  },
  {
    name: 'edit_file',
    description:
      'Replace one exact block of text: old_string must appear exactly once (add surrounding lines to make it ' +
      'unique, or set replace_all). The file must be read first and is refused if it changed on disk since. ' +
      'Use multi_edit for several changes in one file, write_file to create a file or rewrite it whole.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root' },
        old_string: { type: 'string', description: 'Exact text to replace, as it appears in the file' },
        new_string: { type: 'string', description: 'Replacement text' },
        replace_all: { type: 'boolean', description: 'Replace every occurrence (default false)' }
      },
      required: ['path', 'old_string']
    }
  },
  {
    name: 'multi_edit',
    description:
      'Apply several exact-string edits to one file atomically: every edit applies or none is written. ' +
      'Edited in order, so a later old_string sees the result of the earlier ones.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root' },
        edits: {
          type: 'array',
          description: 'Edits applied in order, atomically; at least one',
          items: {
            type: 'object',
            properties: {
              old_string: { type: 'string' },
              new_string: { type: 'string' },
              replace_all: { type: 'boolean' }
            },
            required: ['old_string', 'new_string']
          }
        }
      },
      required: ['path', 'edits']
    }
  },
  {
    name: 'write_file',
    description:
      'Create a file, or replace one whole. Missing folders are created. An existing file must be read first and ' +
      'is refused if it changed on disk since. For a partial change use edit_file or multi_edit instead.',
    input_schema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path relative to the workspace root' },
        content: { type: 'string', description: 'Full file content' }
      },
      required: ['path', 'content']
    }
  },
  {
    name: 'todo_write',
    description:
      'Record or update the task list for this session. Send the whole list every time. ' +
      'Use it for work with three or more steps: keep exactly one item in_progress and mark items completed as ' +
      'you finish them, so the user can see the plan and the progress.',
    input_schema: {
      type: 'object',
      properties: {
        todos: {
          type: 'array',
          description: 'The full list, max 50 items',
          items: {
            type: 'object',
            properties: {
              content: { type: 'string', description: 'What to do, one line' },
              status: { type: 'string', enum: ['pending', 'in_progress', 'completed'] }
            },
            required: ['content', 'status']
          }
        }
      },
      required: ['todos']
    }
  },
  {
    name: 'run_command',
    description:
      'Run a shell command in the workspace root (PowerShell on Windows, bash elsewhere). Returns stdout, stderr ' +
      'and the exit code; Stop kills the whole process tree. With background: true it returns a shell_id at once ' +
      'instead of waiting -- use bash_output to read that output.',
    input_schema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Command line to execute' },
        timeout_sec: { type: 'integer', description: 'Foreground timeout, default 120, max 600' },
        background: { type: 'boolean', description: 'Start it and return a shell_id immediately' }
      },
      required: ['command']
    }
  },
  {
    name: 'bash_output',
    description:
      'Read the output of a background shell started by run_command, waiting up to wait_ms for more. ' +
      'Set kill: true to stop that process tree when a dev server is no longer needed.',
    input_schema: {
      type: 'object',
      properties: {
        shell_id: { type: 'string', description: 'Id from run_command; defaults to the newest shell' },
        wait_ms: { type: 'integer', description: 'How long to wait for new output, default 1000, max 30000' },
        kill: { type: 'boolean', description: 'Stop the process tree after reading' }
      },
      required: []
    }
  },
  {
    name: 'web_fetch',
    description:
      'Fetch a public http(s) URL and return readable text. Local, intranet and metadata addresses are refused, ' +
      'including through redirects.',
    input_schema: {
      type: 'object',
      properties: { url: { type: 'string', description: 'Absolute http(s) URL' } },
      required: ['url']
    }
  }
];

// ---------- helpers ----------

function toInt(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === 'number' ? v : parseInt(String(v ?? ''), 10);
  if (!Number.isFinite(n)) return def;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function walk(
  dir: string,
  depth: number,
  visit: (file: string, rel: string, isDir: boolean) => void,
  root: string,
  glob?: string
): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const abs = path.join(dir, e.name);
    const rel = path.relative(root, abs).split(path.sep).join('/');
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name)) continue;
      visit(abs, rel, true);
      if (depth > 1) walk(abs, depth - 1, visit, root, glob);
    } else if (e.isFile()) {
      if (glob && !e.name.includes(glob)) continue;
      visit(abs, rel, false);
    }
  }
}

/** Glob syntax kept deliberately small: "*", "**", "?" and literals. */
export function globToRegExp(pattern: string): RegExp {
  const normalised = pattern.replace(/\\/g, '/').replace(/^\.\//, '');
  let out = '';
  for (let i = 0; i < normalised.length; i++) {
    const c = normalised[i];
    if (c === '*') {
      if (normalised[i + 1] === '*') {
        const slash = normalised[i + 2] === '/';
        out += slash ? '(?:.*/)?' : '.*';
        i += slash ? 2 : 1;
      } else {
        out += '[^/]*';
      }
    } else if (c === '?') {
      out += '[^/]';
    } else {
      out += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${out}$`);
}

function stripHtml(html: string): string {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr|pre|code)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ---------- read-only executors ----------

function readFile(root: string, input: any): string {
  const abs = resolveInRoot(root, input.path);
  if (!fs.existsSync(abs)) throw new Error(`no such file: ${input.path}`);
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new Error(`${input.path} is a directory, use list_dir`);
  if (st.size > 2 * 1024 * 1024) throw new Error(`file too large (${st.size} bytes), read a line range`);

  const text = fs.readFileSync(abs, 'utf8');
  readTracker.note(abs, text);

  const lines = text.split(/\r?\n/);
  const start = toInt(input.start_line, 1, 1, lines.length || 1);
  const end = toInt(input.end_line, lines.length, start, lines.length || 1);
  const slice = lines.slice(start - 1, end);

  let out = slice.map((l, i) => `${String(start + i).padStart(6)}  ${l}`).join('\n');
  if (out.length > MAX_READ_CHARS) out = out.slice(0, MAX_READ_CHARS) + '\n... [truncated by OrcaDev]';
  return out || '(empty file)';
}

function listDir(root: string, input: any): string {
  const abs = resolveInRoot(root, input.path);
  if (!fs.existsSync(abs)) throw new Error(`no such directory: ${input.path}`);
  if (!fs.statSync(abs).isDirectory()) throw new Error(`${input.path} is a file, not a directory: use read_file`);
  const depth = toInt(input.depth, 2, 1, 5);
  const rows: string[] = [];
  walk(abs, depth, (_abs, rel, isDir) => rows.push(isDir ? rel + '/' : rel), root);
  rows.sort();
  const shown = rows.slice(0, 500);
  const more = rows.length > shown.length ? `\n... and ${rows.length - shown.length} more` : '';
  return (shown.join('\n') || '(empty)') + more;
}

/** Path search: the glob tool, kept separate from browsing one directory. */
function globFiles(root: string, input: any): string {
  const pattern = String(input.pattern ?? '').trim();
  if (!pattern) throw new Error('pattern is required, e.g. src/**/*.ts');
  const re = globToRegExp(pattern);
  const limit = toInt(input.max_results, 200, 1, MAX_GLOB_RESULTS);
  const hits: string[] = [];

  walk(resolveInRoot(root, '.'), 20, (_abs, rel, isDir) => {
    if (isDir || hits.length >= limit) return;
    if (re.test(rel)) hits.push(rel);
  }, root);

  hits.sort();
  if (!hits.length) return `no files match ${pattern}`;
  const shown = hits.slice(0, limit);
  const more = hits.length >= limit ? `\n... stopped at ${limit} files` : '';
  return shown.join('\n') + more;
}

/** Terms of a plain-language query: one-letter words and punctuation carry no signal. */
function queryTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^\p{L}\p{N}_$]+/u)
    .filter((t) => t.length > 1)
    .slice(0, 8);
}

/**
 * Ranked search (the TT-3 "search" slot): plain words, no regex. Every readable
 * file is scored by term hits, a hit in the file name counts twenty text hits,
 * and the best files come back with a few matching lines so the model can decide
 * what to read -- without pulling whole files into the context.
 */
function searchCodebase(root: string, input: any): string {
  const query = String(input.query ?? '').trim();
  if (!query) throw new Error('query is required: plain words, e.g. "approval deny rule"');
  const terms = queryTerms(query);
  if (!terms.length) throw new Error('query needs at least one word of two or more characters');
  const limit = toInt(input.max_results, 10, 1, 50);
  const fileFilter = input.glob ? String(input.glob) : undefined;
  const found: { rel: string; score: number; lines: string[] }[] = [];

  walk(resolveInRoot(root, input.path), 12, (file, rel, isDir) => {
    if (isDir) return;
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    if (size > 1024 * 1024) return;
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    if (text.indexOf('\u0000') !== -1) return; // binary

    const lower = text.toLowerCase();
    let score = 0;
    for (const term of terms) {
      let from = 0;
      let hits = 0;
      for (;;) {
        const at = lower.indexOf(term, from);
        if (at === -1 || hits >= 200) break;
        hits++;
        from = at + term.length;
      }
      score += hits;
    }
    if (!score) return;

    const relLower = rel.toLowerCase();
    score += terms.filter((t) => relLower.includes(t)).length * 20;

    const lines = text.split(/\r?\n/);
    const snippets: string[] = [];
    for (let i = 0; i < lines.length && snippets.length < 3; i++) {
      const low = lines[i].toLowerCase();
      if (terms.some((t) => low.includes(t))) {
        snippets.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 240)}`);
      }
    }
    found.push({ rel, score, lines: snippets });
  }, root, fileFilter);

  if (!found.length) return `no files mention: ${terms.join(', ')}`;
  found.sort((a, b) => b.score - a.score || a.rel.localeCompare(b.rel));
  const top = found.slice(0, limit);
  const body = top.map((f) => `${f.rel} (score ${f.score})\n${f.lines.join('\n')}`).join('\n\n');
  const more =
    found.length > top.length
      ? `\n\n... ${found.length - top.length} more file(s) matched; narrow the query or set glob`
      : '';
  return body + more;
}

function grep(root: string, input: any): string {
  const pattern = String(input.pattern ?? '');
  if (!pattern) throw new Error('pattern is required');
  let re: RegExp;
  try {
    re = new RegExp(pattern, 'm');
  } catch (e: any) {
    throw new Error(`invalid regex: ${e.message}`);
  }
  const abs = resolveInRoot(root, input.path);
  const limit = toInt(input.max_results, 100, 1, MAX_GREP_RESULTS);
  const fileFilter = input.glob ? String(input.glob) : undefined;
  const hits: string[] = [];

  walk(abs, 8, (file, rel, isDir) => {
    if (isDir) return;
    if (hits.length >= limit) return;
    let size = 0;
    try {
      size = fs.statSync(file).size;
    } catch {
      return;
    }
    if (size > 1024 * 1024) return;
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      return;
    }
    if (text.indexOf('\u0000') !== -1) return; // binary
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length && hits.length < limit; i++) {
      if (re.test(lines[i])) {
        hits.push(`${rel}:${i + 1}: ${lines[i].slice(0, 400)}`);
        re.lastIndex = 0;
      }
    }
  }, root, fileFilter);

  if (!hits.length) return 'no matches';
  const more = hits.length >= limit ? `\n... stopped at ${limit} matches` : '';
  return hits.join('\n') + more;
}

// ---------- approval helpers ----------

function newId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : s.slice(0, n - 1) + '…';
}

function approvalsFor(tool: string, input: any): PermissionGrantOption[] | undefined {
  const key = keyArgFor(input);
  if (!key) return undefined;
  const grants: PermissionGrantOption[] = [
    { label: `Always allow ${key.arg} = ${truncate(key.value, 40)}`, rule: exactRule(tool, key.arg, key.value) }
  ];
  const folder = key.arg === 'path' ? folderRule(tool, key.arg, key.value) : undefined;
  if (folder) grants.push({ label: `Always allow ${truncate(folder.note ?? '', 40)}`, rule: folder });
  return grants;
}

function diffPreview(root: string, abs: string, before: string, after: string): DiffPreview {
  const rel = toRel(root, abs);
  return { file: rel, before, after, unified: unifiedDiff(before, after, rel) };
}

/**
 * Refuses to hand back a file the model has not read in this session, or that
 * changed since. Silently rewriting here is how agents lose other people work.
 */
function readBeforeEdit(abs: string, label: string): string {
  const current = fs.readFileSync(abs, 'utf8');
  readTracker.assertFresh(abs, label, current);
  return current;
}

// ---------- write tools: edit_file (one block), multi_edit (atomic), write_file (whole file) ----------

/** Shared guards for every writer: path, existence, size. */
function writerTarget(root: string, input: any): { rel: string; abs: string; exists: boolean } {
  const rel = String(input.path ?? '').trim();
  if (!rel) throw new Error('path is required');
  const abs = resolveInRoot(root, rel);
  const exists = fs.existsSync(abs);
  if (exists) {
    const st = fs.statSync(abs);
    if (st.isDirectory()) throw new Error(`${rel} is a directory, not a file`);
    if (st.size > 2 * 1024 * 1024) throw new Error(`${rel} is too large to edit (over 2 MB)`);
  }
  return { rel, abs, exists };
}

function prepareEditFile(root: string, input: any): PreparedTool {
  // One call, one job: guessing what the model meant is how a file gets clobbered.
  if (Array.isArray(input.edits) || input.content !== undefined) {
    throw new Error(
      'edit_file changes one block only. Use multi_edit with edits[] for several changes, ' +
        'or write_file with content to create or rewrite a whole file.'
    );
  }
  const { rel, abs, exists } = writerTarget(root, input);
  const oldString = typeof input.old_string === 'string' ? input.old_string : '';
  if (!oldString.trim()) {
    throw new Error('old_string is required: the exact text to replace. To create a file use write_file with content.');
  }
  if (!exists) throw new Error(`${rel} does not exist. Create it with write_file and content.`);

  const before = readBeforeEdit(abs, rel);
  const { text: after, applied } = applyEdit(
    before,
    { oldText: oldString, newText: String(input.new_string ?? ''), replaceAll: !!input.replace_all },
    rel
  );
  const stats = diffStats(before, after);

  return {
    approval: {
      id: newId('edit'),
      tool: 'edit_file',
      title: `Edit ${rel}`,
      detail:
        `${applied.replacements} replacement(s)${applied.normalisedEol ? ' · matched across line endings' : ''} · ` +
        `+${stats.added} / -${stats.removed} lines · ${after.length - before.length >= 0 ? '+' : ''}${after.length - before.length} chars`,
      diff: diffPreview(root, abs, before, after),
      grants: approvalsFor('edit_file', input)
    },
    run: async () => {
      fs.writeFileSync(abs, after, 'utf8');
      readTracker.note(abs, after);
      return `edited ${rel}: ${applied.replacements} replacement(s), +${stats.added} / -${stats.removed} lines`;
    }
  };
}

function prepareMultiEdit(root: string, input: any): PreparedTool {
  if (input.old_string !== undefined || input.content !== undefined) {
    throw new Error('multi_edit takes edits only. Use edit_file for one block, write_file for a whole file.');
  }
  const edits = Array.isArray(input.edits) ? (input.edits as any[]) : [];
  if (!edits.length) throw new Error('edits must be a non-empty array of {old_string, new_string}');
  const { rel, abs, exists } = writerTarget(root, input);
  if (!exists) throw new Error(`${rel} does not exist. Create it with write_file and content.`);

  const specs = edits.map((e: any, i: number) => {
    if (!e || typeof e !== 'object') throw new Error(`edit #${i + 1}: must be an object`);
    if (typeof e.old_string !== 'string' || typeof e.new_string !== 'string') {
      throw new Error(`edit #${i + 1}: old_string and new_string are required strings`);
    }
    return { oldText: e.old_string, newText: e.new_string, replaceAll: !!e.replace_all };
  });

  const before = readBeforeEdit(abs, rel);
  const { text: after, applied } = applyEdits(before, specs, rel);
  const stats = diffStats(before, after);
  const replacements = applied.reduce((n, a) => n + a.replacements, 0);

  return {
    approval: {
      id: newId('multi'),
      tool: 'multi_edit',
      title: `Multi-edit ${rel} (${specs.length} edits)`,
      detail: `${specs.length} edits · ${replacements} replacement(s) · +${stats.added} / -${stats.removed} lines`,
      diff: diffPreview(root, abs, before, after),
      grants: approvalsFor('multi_edit', input)
    },
    run: async () => {
      fs.writeFileSync(abs, after, 'utf8');
      readTracker.note(abs, after);
      return `edited ${rel}: ${specs.length} edits, ${replacements} replacement(s), +${stats.added} / -${stats.removed} lines`;
    }
  };
}

function prepareWriteFile(root: string, input: any): PreparedTool {
  if (typeof input.content !== 'string') {
    throw new Error('content is required: the whole file text. For a partial change use edit_file or multi_edit.');
  }
  const content = input.content;
  if (content.length > 2 * 1024 * 1024) throw new Error('content is larger than 2 MB; write a smaller file');
  const { rel, abs, exists } = writerTarget(root, input);

  // Overwriting a file the model has not read is how other people's work is lost.
  const before = exists ? readBeforeEdit(abs, rel) : '';
  const stats = diffStats(before, content);

  return {
    approval: {
      id: newId(exists ? 'write' : 'create'),
      tool: 'write_file',
      title: `${exists ? 'Overwrite' : 'Create'} ${rel}`,
      detail: `${exists ? 'whole file replaced' : 'new file'} · +${stats.added} / -${stats.removed} lines · ${content.length} chars`,
      diff: diffPreview(root, abs, before, content),
      grants: approvalsFor('write_file', input)
    },
    run: async () => {
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
      readTracker.note(abs, content);
      return `wrote ${content.length} chars to ${rel} (+${stats.added} / -${stats.removed} lines)`;
    }
  };
}

// ---------- todo_write: the session plan, kept in the transcript (TT-3) ----------

export type TodoStatus = 'pending' | 'in_progress' | 'completed';

export interface TodoItem {
  content: string;
  status: TodoStatus;
}

const TODO_STATUSES: TodoStatus[] = ['pending', 'in_progress', 'completed'];
const MAX_TODOS = 50;
const MAX_TODO_CONTENT = 200;

let todos: TodoItem[] = [];

/** Current plan, copied so callers cannot mutate the agent's list. */
export function getTodos(): TodoItem[] {
  return todos.map((t) => ({ ...t }));
}

export function resetTodos(): void {
  todos = [];
}

/**
 * The whole list is sent every call -- no partial updates to reconcile. The
 * session state is the only thing this tool touches, so it needs no approval.
 */
function todoWrite(input: any): string {
  const raw = Array.isArray(input.todos) ? (input.todos as any[]) : undefined;
  if (!raw) throw new Error('todos is required: an array of {content, status}; send [] to clear the list');
  if (raw.length > MAX_TODOS) throw new Error(`at most ${MAX_TODOS} items, got ${raw.length}`);

  const next: TodoItem[] = raw.map((item, i) => {
    if (!item || typeof item !== 'object') throw new Error(`todo #${i + 1}: must be an object`);
    const content = String(item.content ?? '').trim();
    if (!content) throw new Error(`todo #${i + 1}: content is required`);
    if (content.length > MAX_TODO_CONTENT) {
      throw new Error(`todo #${i + 1}: content is longer than ${MAX_TODO_CONTENT} characters`);
    }
    const status = String(item.status ?? 'pending').trim() as TodoStatus;
    if (!TODO_STATUSES.includes(status)) {
      throw new Error(`todo #${i + 1}: status must be pending, in_progress or completed, got "${status}"`);
    }
    return { content, status };
  });

  const active = next.filter((t) => t.status === 'in_progress').length;
  if (active > 1) {
    throw new Error(`only one todo can be in_progress, got ${active}. Mark the others pending or completed.`);
  }

  todos = next;
  if (!next.length) return 'todo list cleared.';
  const done = next.filter((t) => t.status === 'completed').length;
  const rows = next.map((t, i) => {
    const mark = t.status === 'completed' ? 'x' : t.status === 'in_progress' ? '>' : ' ';
    return `${i + 1}. [${mark}] ${t.content}`;
  });
  return `todos (${done}/${next.length} done):\n${rows.join('\n')}`;
}

// ---------- run_command (TT-38: Stop kills the tree within ~2 s) ----------

interface Running {
  child: cp.ChildProcess;
  label: string;
}

const running = new Set<Running>();

/** Kills every process whose parent chain leads to pid, even if pid is already dead. */
function sweepDescendants(pid: number): void {
  const ps =
    '$p=@{}; Get-CimInstance Win32_Process | ForEach-Object { $p[[int]$_.ProcessId]=[int]$_.ParentProcessId }; ' +
    `$kill=@(${pid}); $more=$true; while($more){ $more=$false; foreach($k in $p.Keys){ if($kill -contains $p[$k] -and $kill -notcontains $k){ $kill+=$k; $more=$true } } }; ` +
    'foreach($k in $kill){ taskkill /pid $k /F 2>$null | Out-Null }';
  try {
    cp.spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { windowsHide: true }).on('error', () => undefined);
  } catch {
    /* best effort */
  }
}

function killTree(child: cp.ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      cp.spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true }).on('error', () => undefined);
    } catch {
      /* nothing else to do */
    }
    // taskkill /T snapshots the tree once: grandchildren born during the kill, or
    // orphaned under the dead wrapper, survive it. Sweep the parent chain twice.
    for (const delay of [400, 1200]) {
      setTimeout(() => sweepDescendants(child.pid!), delay);
    }
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  }
}

/** Called by Stop and on deactivate, so no orphan dev servers survive a session. */
export function killAllProcesses(): number {
  let n = 0;
  for (const r of running) {
    killTree(r.child);
    n++;
  }
  running.clear();
  shells.clear();
  return n;
}

/**
 * The shell the tool advertises: PowerShell on Windows, bash/sh elsewhere.
 * `shell: true` would quietly mean cmd.exe on Windows, where `Write-Output`
 * and friends do not exist, so the file and args are chosen explicitly.
 */
function shellSpec(command: string): { file: string; args: string[] } {
  if (process.platform === 'win32') {
    return {
      file: 'powershell.exe',
      args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', command]
    };
  }
  const shell = fs.existsSync('/bin/bash') ? '/bin/bash' : '/bin/sh';
  return { file: shell, args: ['-lc', command] };
}

// ---------- background shells: run_command background:true + bash_output ----------

interface BackgroundShell {
  id: string;
  command: string;
  child: cp.ChildProcess;
  out: string;
  err: string;
  truncated: boolean;
  exitCode: number | null;
  done: boolean;
  /** How much of out/err the model has already been shown. */
  seenOut: number;
  seenErr: number;
  waiters: Set<() => void>;
}

const BACKGROUND_CAP = 200_000;
const MAX_BACKGROUND = 10;

const shells = new Map<string, BackgroundShell>();
let shellSeq = 0;

function wake(shell: BackgroundShell): void {
  for (const w of shell.waiters) w();
  shell.waiters.clear();
}

function newestShell(): BackgroundShell | undefined {
  let latest: BackgroundShell | undefined;
  for (const s of shells.values()) latest = s; // Map keeps insertion order
  return latest;
}

function startBackground(root: string, command: string): BackgroundShell {
  // A long session must not pile up dead shells, but a live one is never dropped silently.
  for (const s of Array.from(shells.values())) {
    if (shells.size < MAX_BACKGROUND) break;
    if (s.done) shells.delete(s.id);
  }
  if (shells.size >= MAX_BACKGROUND) {
    throw new Error(
      `${shells.size} background shells are already tracked (max ${MAX_BACKGROUND}). ` +
        'Finish one with bash_output (kill: true) or read the finished ones first.'
    );
  }

  const spec = shellSpec(command);
  const child = cp.spawn(spec.file, spec.args, {
    cwd: root,
    windowsHide: true,
    detached: process.platform !== 'win32'
  });
  shellSeq += 1;
  const shell: BackgroundShell = {
    id: `shell-${shellSeq}`,
    command,
    child,
    out: '',
    err: '',
    truncated: false,
    exitCode: null,
    done: false,
    seenOut: 0,
    seenErr: 0,
    waiters: new Set()
  };
  shells.set(shell.id, shell);

  const entry: Running = { child, label: command.slice(0, 80) };
  running.add(entry);

  const collect = (chunk: Buffer, toErr: boolean) => {
    const text = chunk.toString('utf8');
    if (toErr) {
      if (shell.err.length < BACKGROUND_CAP) shell.err += text;
      else shell.truncated = true;
    } else if (shell.out.length < BACKGROUND_CAP) {
      shell.out += text;
    } else {
      shell.truncated = true;
    }
    wake(shell);
  };

  child.stdout?.on('data', (c: Buffer) => collect(c, false));
  child.stderr?.on('data', (c: Buffer) => collect(c, true));

  const finish = (code: number | null) => {
    shell.done = true;
    shell.exitCode = code;
    running.delete(entry);
    wake(shell);
  };
  child.on('error', () => finish(null));
  child.on('close', (code) => finish(code));
  return shell;
}

function pickShell(input: any): BackgroundShell {
  const wanted = input.shell_id === undefined || input.shell_id === null ? '' : String(input.shell_id).trim();
  if (wanted) {
    const found = shells.get(wanted);
    if (found) return found;
    const live = [...shells.keys()].join(', ');
    throw new Error(
      `no background shell "${wanted}". ${live ? `Tracked: ${live}.` : 'None are running: start one with run_command and background: true.'}`
    );
  }
  const latest = newestShell();
  if (!latest) throw new Error('no background shell is running: start one with run_command and background: true');
  return latest;
}

/** Hands back only what the model has not seen yet, so polling stays cheap. */
function renderShell(shell: BackgroundShell, killed: boolean): string {
  const newOut = shell.out.slice(shell.seenOut);
  const newErr = shell.err.slice(shell.seenErr);
  shell.seenOut = shell.out.length;
  shell.seenErr = shell.err.length;

  const code = shell.exitCode === null ? 'no exit code' : `exit code ${shell.exitCode}`;
  const parts: string[] = [
    `shell ${shell.id}: ${truncate(shell.command, 120)}`,
    `--- ${shell.done ? `finished (${code})` : killed ? `killed by this call (${code})` : 'running'} ---`,
    newOut.trim() ? `stdout:\n${newOut.trimEnd()}` : 'stdout: (nothing new)'
  ];
  if (newErr.trim()) parts.push(`--- stderr ---\n${newErr.trimEnd()}`);
  if (shell.truncated) parts.push(`... [kept only the first ${BACKGROUND_CAP} chars of this shell's output]`);

  if (shell.done) {
    shells.delete(shell.id); // read and finished: nothing left to poll
  } else if (killed) {
    parts.push('--- the process tree was sent a kill; call bash_output again to confirm it exited ---');
  } else {
    parts.push('... still running: call bash_output again (wait_ms) to follow it, or kill: true to stop it.');
  }
  return parts.join('\n\n');
}

function bashOutput(input: any): Promise<string> {
  const shell = pickShell(input);
  const waitMs = toInt(input.wait_ms, 1000, 0, 30_000);
  const kill = !!input.kill;

  return new Promise<string>((resolve) => {
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      shell.waiters.delete(onProgress);
      if (kill && !shell.done) killTree(shell.child);
      resolve(renderShell(shell, kill && !shell.done));
    };
    const onProgress = () => {
      if (kill || shell.done || shell.out.length > shell.seenOut || shell.err.length > shell.seenErr) finish();
    };

    if (waitMs === 0 || kill) {
      finish();
      return;
    }
    timer = setTimeout(finish, waitMs);
    shell.waiters.add(onProgress);
    onProgress(); // answers at once when there is already something new
  });
}

function runCommand(root: string, input: any, host: ToolHost): Promise<string> {
  const command = String(input.command ?? '').trim();
  if (!command) return Promise.reject(new Error('command is required'));

  // Background: hand back an id at once; bash_output reads it later.
  if (input.background) {
    try {
      const shell = startBackground(root, command);
      return Promise.resolve(
        `started ${shell.id}: ${truncate(command, 120)}\n` +
          `Read it with bash_output (shell_id "${shell.id}"); the process tree dies with the session or with kill: true.`
      );
    } catch (e: any) {
      return Promise.reject(e);
    }
  }

  const timeoutSec = toInt(input.timeout_sec, 120, 1, 600);

  return new Promise<string>((resolve) => {
    const shell = shellSpec(command);
    const child = cp.spawn(shell.file, shell.args, {
      cwd: root,
      windowsHide: true,
      detached: process.platform !== 'win32'
    });

    const entry: Running = { child, label: command.slice(0, 80) };
    running.add(entry);

    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timedOut = false;
    let stopped = false;
    const CAP = 200_000;
    const collect = (chunk: Buffer, toErr: boolean) => {
      const text = chunk.toString('utf8');
      if (toErr) {
        if (stderr.length < CAP) stderr += text;
        else truncated = true;
      } else if (stdout.length < CAP) {
        stdout += text;
      } else {
        truncated = true;
      }
    };

    child.stdout?.on('data', (c: Buffer) => collect(c, false));
    child.stderr?.on('data', (c: Buffer) => collect(c, true));

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutSec * 1000);

    const signal = host.signal?.();
    const onAbort = () => {
      stopped = true;
      killTree(child);
    };
    signal?.addEventListener('abort', onAbort);

    const finish = (code: number | null, error?: Error) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      running.delete(entry);

      const parts: string[] = [];
      parts.push(stdout.trim() ? `stdout:\n${stdout.trimEnd()}` : 'stdout: (empty)');
      if (stderr.trim()) parts.push(`--- stderr ---\n${stderr.trimEnd()}`);
      if (truncated) parts.push(`... [output truncated at ${CAP} chars]`);
      if (timedOut) parts.push(`--- timed out after ${timeoutSec}s; the process tree was killed ---`);
      if (stopped) parts.push('--- stopped by the user; the process tree was killed ---');
      if (error) parts.push(`--- failed to start: ${error.message} ---`);
      parts.push(`--- exit code: ${code === null ? 'none' : code} ---`);
      resolve(parts.join('\n\n'));
    };

    child.on('error', (err) => finish(null, err));
    child.on('close', (code) => finish(code));
  });
}

// ---------- web_fetch ----------

function prepareWebFetch(root: string, input: any, host: ToolHost): PreparedTool {
  const url = String(input.url ?? '').trim();
  if (!url) throw new Error('url is required');

  return {
    approval: {
      id: newId('fetch'),
      tool: 'web_fetch',
      title: `Fetch ${url}`,
      detail: 'outbound HTTPS request; local and intranet hosts are refused',
      grants: approvalsFor('web_fetch', input)
    },
    run: async () => {
      const res = await safeFetch(url, { proxy: host.proxy(), signal: host.signal?.() });
      const looksHtml = /^\s*<(!doctype|html|head|body)/i.test(res.text);
      const text = looksHtml ? stripHtml(res.text) : res.text.trim();
      const head = `HTTP ${res.status} ${res.statusText}${res.truncated ? ' (truncated)' : ''} · ${res.finalUrl}`;
      const tail = text.length > MAX_FETCH_CHARS ? text.slice(0, MAX_FETCH_CHARS) + '\n... [truncated by OrcaDev]' : text;
      return `${head}\n\n${tail || '(no text content)'}`;
    }
  };
}

// ---------- dispatch ----------

/**
 * Phase 1: validate the call and build what the user will see. Read-only tools
 * come back with no approval; mutating ones carry a diff or a command preview.
 * Throws a model-readable error for anything that cannot run as asked.
 */
export async function prepareTool(name: string, input: any, host: ToolHost): Promise<PreparedTool> {
  const root = host.root();
  const args = input && typeof input === 'object' ? input : {};

  switch (name) {
    case 'read_file':
      return { run: async () => readFile(root, args) };
    case 'list_dir':
      return { run: async () => listDir(root, args) };
    case 'glob':
      return { run: async () => globFiles(root, args) };
    case 'grep':
      return { run: async () => grep(root, args) };
    case 'search_codebase':
      return { run: async () => searchCodebase(root, args) };
    case 'edit_file':
      return prepareEditFile(root, args);
    case 'multi_edit':
      return prepareMultiEdit(root, args);
    case 'write_file':
      return prepareWriteFile(root, args);
    case 'todo_write':
      // Session state only: nothing on disk, nothing to approve.
      return { run: async () => todoWrite(args) };
    case 'bash_output':
      return { run: () => bashOutput(args) };
    case 'run_command': {
      const command = String(args.command ?? '').trim();
      if (!command) throw new Error('command is required');
      const background = !!args.background;
      return {
        approval: {
          id: newId('run'),
          tool: 'run_command',
          title: `Run: ${truncate(command, 120)}`,
          detail: background
            ? 'shell in the workspace root · runs in the background until bash_output kills it or the session ends'
            : `shell in the workspace root · timeout ${toInt(args.timeout_sec, 120, 1, 600)}s`,
          grants: approvalsFor('run_command', args)
        },
        run: () => runCommand(root, args, host)
      };
    }
    case 'web_fetch':
      return prepareWebFetch(root, args, host);
    default:
      throw new Error(`unknown tool: ${name}. Available tools: ${TOOLS.map((t) => t.name).join(', ')}`);
  }
}

/**
 * Phase 2 for tests and simple hosts: prepare, ask, run. The agent uses the two
 * phases separately so the permission policy sits between them.
 */
export async function runTool(name: string, input: any, host: ToolHost): Promise<string> {
  const prepared = await prepareTool(name, input, host);
  if (prepared.approval) {
    const answer = await host.approve(prepared.approval);
    const allowed = typeof answer === 'boolean' ? answer : !!answer?.allow;
    if (!allowed) {
      const reason = typeof answer === 'object' && answer?.reason ? `: ${answer.reason}` : '';
      throw new Error(`the user declined: ${prepared.approval.title}${reason}`);
    }
  }
  return prepared.run();
}



