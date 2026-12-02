// paths.ts -- the workspace jail. Every path that reaches the disk goes through
// resolveInRoot(), so a tool cannot touch anything outside the workspace root.
// Kept free of the vscode API: scripts/jail.ts exercises it directly.
//
// Threat model (TT-20): ".." chains, absolute paths, UNC/device paths, Windows
// short names and trailing dots, case folding, unicode normalization, and
// symlinks/junctions that point outside the root.
import * as fs from 'fs';
import * as path from 'path';

const isWin = process.platform === 'win32';

/** Folded comparison form: NFC everywhere, lower case on Windows. */
function fold(p: string): string {
  const n = p.normalize('NFC');
  return isWin ? n.toLowerCase() : n;
}

/** Root as the OS really sees it (symlinked workspace folders are common). */
export function realRoot(root: string): string {
  const abs = path.resolve(root);
  try {
    return fs.realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/** True when abs is root or sits below it. Does not resolve symlinks. */
export function isInside(root: string, abs: string): boolean {
  const r = fold(path.resolve(root));
  const a = fold(path.resolve(abs));
  if (a === r) return true;
  const rel = path.relative(r, a);
  return rel.length > 0 && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function separators(p: string): string {
  return isWin ? p.replace(/\//g, '\\') : p;
}

/**
 * Windows removes trailing dots and spaces from every path segment, so
 * "src/../secret." and "src/../secret" are the same file. Normalise first,
 * then jail -- never the other way round.
 */
function normalizeWin32Segments(p: string): string {
  if (!isWin) return p;
  return p
    .split('\\')
    .map((seg) => seg.replace(/[. ]+$/, ''))
    .join('\\');
}

function rejectUnsafe(raw: string): void {
  if (raw.length > 4096) throw new Error('path is too long');
  if (raw.includes('\0')) throw new Error('path contains a NUL byte');
  if (/^\\\\[?.]\\/.test(raw)) throw new Error(`device paths are not allowed: ${raw}`);
  if (isWin && /^\\\\(?!\?\\)/.test(raw)) throw new Error(`UNC paths are not allowed: ${raw}`);
  if (/^~(\/|\\)?/.test(raw)) throw new Error(`home-relative paths are not allowed, use a workspace path: ${raw}`);
}

/**
 * Real path of the nearest existing ancestor, with the not-yet-existing tail
 * appended again. Resolving only the ancestor is what keeps a *new* file
 * creatable: without the tail, every write of a fresh file would look like a
 * directory and be refused.
 */
function realpathNearest(abs: string): string {
  const tail: string[] = [];
  let cur = abs;
  for (let i = 0; i < 64; i++) {
    try {
      const real = fs.realpathSync.native(cur);
      return tail.length ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return abs;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
  return abs;
}

export interface ResolveOptions {
  /** Treat the path as a directory (used by list_dir). */
  directory?: boolean;
}

/**
 * Resolves a user/model supplied path against the workspace root and throws
 * unless the result is inside it. Symlinks are resolved, so a link inside the
 * workspace that points outside is rejected too.
 */
export function resolveInRoot(root: string, p?: string, _opts: ResolveOptions = {}): string {
  const raw = separators(String(p ?? '.').trim() || '.');
  rejectUnsafe(raw);

  const base = realRoot(root);
  const candidate = normalizeWin32Segments(path.resolve(base, raw));

  if (!isInside(base, candidate)) {
    throw new Error(`path escapes the workspace: ${p}`);
  }
  // A raw absolute path that stays inside the root is fine (models do send them).
  const real = realpathNearest(candidate);
  if (!isInside(base, real)) {
    throw new Error(`path resolves outside the workspace through a link: ${p}`);
  }
  return real === candidate ? candidate : real;
}

/** Path shown to the user and to the model: always forward slashes, root-relative. */
export function toRel(root: string, abs: string): string {
  const rel = path.relative(realRoot(root), abs);
  return (rel || '.').split(path.sep).join('/');
}

/** Reads a workspace file, refusing anything the jail rejects. */
export function readUtf8(root: string, p: string, maxBytes = 2 * 1024 * 1024): { abs: string; text: string } {
  const abs = resolveInRoot(root, p);
  const st = fs.statSync(abs);
  if (st.isDirectory()) throw new Error(`${p} is a directory, use list_dir`);
  if (st.size > maxBytes) throw new Error(`file too large (${st.size} bytes), read a line range`);
  return { abs, text: fs.readFileSync(abs, 'utf8') };
}
