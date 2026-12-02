// scripts/smoke.ts -- offline smoke test for the tool layer + optional live model list.
// Run: node node_modules\esbuild\bin\esbuild scripts\smoke.ts --bundle --platform=node
//        --format=cjs --outfile=%TEMP%\smoke.cjs ; node %TEMP%\smoke.cjs
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { getTodos, runTool, TOOLS, ToolHost } from '../src/tools';
import { createClient, fetchModels, listModels } from '../src/client';
import { Agent } from '../src/agent';
import { buildSystemPrompt } from '../src/prompt';
import { evaluate, folderRule, parseRules } from '../src/permissions';
import { costOf, formatUsd, resolvePrice } from '../src/cost';

const root = process.env.SMOKE_ROOT || process.cwd();

const host: ToolHost = {
  root: () => root,
  approve: async () => ({ allow: true }),
  proxy: () => process.env.SMOKE_PROXY || undefined
};

let failures = 0;

function check(name: string, ok: boolean, extra?: unknown): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra === undefined ? '' : ' :: ' + String(extra).slice(0, 160)}`);
}

/**
 * A background shell reports output and the exit code in separate reads, so poll
 * until the needle shows up. A finished shell is dropped after it is read, which
 * is why the loop stops on the first match.
 */
async function pollShell(shellId: string, needle: RegExp, tries = 8): Promise<string> {
  let text = '';
  for (let i = 0; i < tries; i++) {
    text += await runTool('bash_output', { shell_id: shellId, wait_ms: 5000 }, host);
    if (needle.test(text)) break;
  }
  return text;
}

async function main(): Promise<void> {
  // A crashed earlier run can leave a temp file behind; the read-before-write
  // guard would (correctly) refuse to overwrite something it never saw.
  for (const leftover of ['.smoke-out.txt', '.smoke-edit.txt', '.smoke-dup.txt']) {
    fs.rmSync(path.join(root, leftover), { recursive: true, force: true });
  }
  fs.rmSync(path.join(root, '.smoke-dir'), { recursive: true, force: true });

  const names = TOOLS.map((t: any) => t.name);
  const expected = [
    'read_file',
    'list_dir',
    'glob',
    'grep',
    'search_codebase',
    'edit_file',
    'multi_edit',
    'write_file',
    'todo_write',
    'run_command',
    'bash_output',
    'web_fetch'
  ];
  check(
    'registry holds exactly the twelve vision tools',
    names.length === 12 && new Set(names).size === 12 && expected.every((n) => names.includes(n)),
    names.join(', ')
  );

  const listProps = TOOLS.find((t: any) => t.name === 'list_dir')?.input_schema?.properties ?? {};
  check('list_dir browses only: no pattern argument', !listProps.pattern && !!listProps.path, Object.keys(listProps).join(', '));

  const firstLines = await runTool('read_file', { path: 'package.json', start_line: 1, end_line: 3 }, host);
  check('read_file returns numbered lines', firstLines.includes('"name": "orcadev"'), firstLines.split('\n')[0]);

  const listing = await runTool('list_dir', { path: '.', depth: 2 }, host);
  check(
    'list_dir lists dirs and files',
    listing.includes('src/') && listing.includes('src/extension.ts') && listing.includes('media/main.js') && !listing.includes('node_modules'),
    listing.split('\n').length + ' rows'
  );

  const found = await runTool('glob', { pattern: 'src/**/*.ts' }, host);
  check(
    'glob finds files by path pattern',
    found.includes('src/tools.ts') && found.includes('src/net.ts') && !found.includes('node_modules'),
    found.split('\n')[0]
  );

  const noGlob = await runTool('glob', { pattern: 'src/**/*.nope' }, host);
  check('glob says so when nothing matches', /no files match/.test(noGlob), noGlob.slice(0, 80));

  const grep = await runTool('grep', { pattern: '"name": "orcadev"', glob: '.json', max_results: 5 }, host);
  check('grep finds package.json name', /^package\.json:\d+:/m.test(grep) && !grep.includes('node_modules'), grep.split('\n')[0]);

  const ranked = await runTool('search_codebase', { query: 'permission rules deny', glob: '.ts', max_results: 5 }, host);
  check(
    'search_codebase ranks permissions.ts first and shows matching lines',
    ranked.split('\n')[0].startsWith('src/permissions.ts') && /score \d+/.test(ranked) && ranked.includes(':'),
    ranked.split('\n')[0]
  );

  let emptyQuery = '';
  try {
    await runTool('search_codebase', { query: 'a' }, host);
  } catch (e: any) {
    emptyQuery = String(e?.message ?? e);
  }
  check('search_codebase asks for real words', /two or more characters/.test(emptyQuery), emptyQuery.slice(0, 80));

  let escaped = false;
  try {
    await runTool('read_file', { path: '../package.json' }, host);
  } catch (e: any) {
    escaped = /escapes the workspace/.test(String(e?.message));
  }
  check('path traversal is rejected', escaped);

  await runTool('write_file', { path: '.smoke-out.txt', content: 'hello smoke\n' }, host);
  const back = await runTool('read_file', { path: '.smoke-out.txt' }, host);
  check('write_file creates a file, read_file reads it back', back.includes('hello smoke'));

  const nested = await runTool('write_file', { path: '.smoke-dir/nested/new.txt', content: 'created\n' }, host);
  const nestedBack = await runTool('read_file', { path: '.smoke-dir/nested/new.txt' }, host);
  check('write_file creates missing folders for a new file', /wrote 8 chars/.test(nested) && nestedBack.includes('created'), nested);
  fs.rmSync(path.join(root, '.smoke-dir'), { recursive: true, force: true });
  fs.unlinkSync(path.join(root, '.smoke-out.txt'));

  const cmd = await runTool('run_command', { command: 'Write-Output smoke-ok', timeout_sec: 20 }, host);
  check('run_command executes and reports exit code', /smoke-ok/.test(cmd) && /exit code: 0/.test(cmd), cmd.split('\n')[0]);

  // --- safe editing: read-before-edit, exact match, ambiguity ---
  await runTool('write_file', { path: '.smoke-edit.txt', content: 'alpha\nbeta\ngamma\n' }, host);

  // Use a file the process has never read: a whole-file write seeds the read
  // tracker, so a refusal on it would prove nothing.
  let unread = '';
  try {
    await runTool('edit_file', { path: 'tsconfig.json', old_string: '"compilerOptions"', new_string: '"compilerOptions"' }, host);
  } catch (e: any) {
    unread = String(e?.message ?? e);
  }
  check('edit without a prior read is refused', /has not been read/.test(unread), unread.slice(0, 90));

  await runTool('read_file', { path: '.smoke-edit.txt' }, host);
  const edited = await runTool('edit_file', { path: '.smoke-edit.txt', old_string: 'beta', new_string: 'BETA' }, host);
  check('edit_file applies one exact match', /edited \.smoke-edit\.txt/.test(edited), edited.slice(0, 90));

  let stale = '';
  try {
    await runTool('edit_file', { path: '.smoke-edit.txt', old_string: 'beta', new_string: 'BETA' }, host);
  } catch (e: any) {
    stale = String(e?.message ?? e);
  }
  check('edit after the file moved on is refused', /stale|changed on disk|no longer (?:contains|matches)/.test(stale), stale.slice(0, 90));

  await runTool('write_file', { path: '.smoke-dup.txt', content: 'dup\ndup\n' }, host);
  await runTool('read_file', { path: '.smoke-dup.txt' }, host);
  let ambiguous = '';
  try {
    await runTool('edit_file', { path: '.smoke-dup.txt', old_string: 'dup', new_string: 'x' }, host);
  } catch (e: any) {
    ambiguous = String(e?.message ?? e);
  }
  check('ambiguous match asks for more context', /2 (?:times|places)|not unique|multiple/i.test(ambiguous), ambiguous.slice(0, 90));

  const multi = await runTool(
    'multi_edit',
    {
      path: '.smoke-edit.txt',
      edits: [
        { old_string: 'alpha', new_string: 'ALPHA' },
        { old_string: 'gamma', new_string: 'GAMMA' }
      ]
    },
    host
  );
  check('multi_edit applies several edits in one call', /2 edits/.test(multi), multi.slice(0, 90));

  // Atomic: the second edit cannot match, so the first must not be written either.
  const beforeFailed = await runTool('read_file', { path: '.smoke-edit.txt' }, host);
  let atomic = '';
  try {
    await runTool(
      'multi_edit',
      {
        path: '.smoke-edit.txt',
        edits: [
          { old_string: 'ALPHA', new_string: 'one' },
          { old_string: 'no-such-text-anywhere', new_string: 'two' }
        ]
      },
      host
    );
  } catch (e: any) {
    atomic = String(e?.message ?? e);
  }
  const afterFailed = await runTool('read_file', { path: '.smoke-edit.txt' }, host);
  const atomicOk = /edit #2 failed/.test(atomic) && afterFailed === beforeFailed;
  check(
    'multi_edit is all or nothing',
    atomicOk,
    atomicOk ? atomic.split('\n')[0] : `before=${JSON.stringify(beforeFailed)} after=${JSON.stringify(afterFailed)}`
  );

  const whole = await runTool('write_file', { path: '.smoke-edit.txt', content: 'reset\n' }, host);
  const wholeBack = await runTool('read_file', { path: '.smoke-edit.txt' }, host);
  check('write_file replaces the whole file after a read', /wrote 6 chars/.test(whole) && wholeBack.includes('reset'), whole);

  let mixed = '';
  try {
    await runTool('edit_file', { path: '.smoke-edit.txt', old_string: 'reset', new_string: 'x', content: 'y' }, host);
  } catch (e: any) {
    mixed = String(e?.message ?? e);
  }
  check('edit_file refuses to mix modes', /one block only/.test(mixed), mixed.slice(0, 90));

  let mixedMulti = '';
  try {
    await runTool('multi_edit', { path: '.smoke-edit.txt', old_string: 'reset', new_string: 'x' }, host);
  } catch (e: any) {
    mixedMulti = String(e?.message ?? e);
  }
  check('multi_edit refuses to mix modes', /takes edits only/.test(mixedMulti), mixedMulti.slice(0, 90));

  let noTarget = '';
  try {
    await runTool('edit_file', { path: '.smoke-missing.txt', old_string: 'a', new_string: 'b' }, host);
  } catch (e: any) {
    noTarget = String(e?.message ?? e);
  }
  check('edit_file tells the model to create a missing file', /does not exist/.test(noTarget), noTarget.slice(0, 90));

  fs.unlinkSync(path.join(root, '.smoke-edit.txt'));
  fs.unlinkSync(path.join(root, '.smoke-dup.txt'));

  // --- todo_write: the session plan, one item in progress ---
  const todo = await runTool(
    'todo_write',
    {
      todos: [
        { content: 'read the tool layer', status: 'completed' },
        { content: 'write the checks', status: 'in_progress' }
      ]
    },
    host
  );
  check('todo_write stores the plan', /1\/2 done/.test(todo) && getTodos().length === 2, todo.split('\n')[0]);

  let twoActive = '';
  try {
    await runTool(
      'todo_write',
      {
        todos: [
          { content: 'a', status: 'in_progress' },
          { content: 'b', status: 'in_progress' }
        ]
      },
      host
    );
  } catch (e: any) {
    twoActive = String(e?.message ?? e);
  }
  check('todo_write allows one in_progress at a time', /only one todo/.test(twoActive), twoActive.slice(0, 90));

  const cleared = await runTool('todo_write', { todos: [] }, host);
  check('todo_write clears the list', /cleared/.test(cleared) && getTodos().length === 0, cleared);

  // --- background shell: run_command background:true + bash_output ---
  const bg = await runTool('run_command', { command: 'node -e "console.log(\'bg-ok\')"', background: true }, host);
  const shellId = /shell-\d+/.exec(bg)?.[0] ?? '';
  check('run_command background returns a shell id at once', !!shellId && /^started shell-/.test(bg), bg.split('\n')[0]);

  const bgOut = await pollShell(shellId, /finished \(exit code 0\)/);
  check(
    'bash_output reads the output and the exit code',
    /bg-ok/.test(bgOut) && /finished \(exit code 0\)/.test(bgOut),
    bgOut.split('\n').slice(0, 2).join(' | ')
  );

  const longRunning = await runTool('run_command', { command: 'node -e "setInterval(function () {}, 1000)"', background: true }, host);
  const longId = /shell-\d+/.exec(longRunning)?.[0] ?? '';
  const killed = await runTool('bash_output', { shell_id: longId, wait_ms: 300, kill: true }, host);
  check('bash_output kills a background shell on request', /killed|finished/.test(killed) && !/still running/.test(killed), killed.split('\n')[1]);

  const confirmed = await pollShell(longId, /finished \(/);
  check('a killed shell reports an exit code', /finished \(/.test(confirmed), confirmed.split('\n')[1]);

  let unknownShell = '';
  try {
    await runTool('bash_output', { shell_id: 'shell-9999', wait_ms: 0 }, host);
  } catch (e: any) {
    unknownShell = String(e?.message ?? e);
  }
  check('bash_output names the id it cannot find', /no background shell "shell-9999"/.test(unknownShell), unknownShell.slice(0, 90));

  // --- permission matrix: deny wins, first allow, default ask ---
  const policy = parseRules([
    { tool: 'run_command', action: 'deny', match: { command: 'rm\\s+-rf' }, note: 'no recursive deletes' },
    { tool: 'edit_file', action: 'allow', match: { path: '^src/' } }
  ]);
  check('parseRules accepts a valid list', policy.rules.length === 2 && policy.errors.length === 0, policy.errors.join('; '));

  const bad = parseRules([{ tool: '', action: 'maybe' }]);
  check('parseRules reports invalid rules', bad.rules.length === 0 && bad.errors.length === 2, bad.errors.join('; '));

  const ask = { default: 'ask' as const, rules: policy.rules };
  check(
    'deny wins over a matching allow',
    evaluate(ask, 'run_command', { command: 'rm -rf /' }).action === 'deny',
    evaluate(ask, 'run_command', { command: 'rm -rf /' }).reason
  );
  check('first matching allow applies', evaluate(ask, 'edit_file', { path: 'src/a.ts' }).action === 'allow');
  check('unlisted calls fall back to ask', evaluate(ask, 'grep', { path: 'src/a.ts' }).action === 'ask');
  check('default deny blocks everything unlisted', evaluate({ default: 'deny', rules: [] }, 'read_file', {}).action === 'deny');

  const grant = folderRule('edit_file', 'path', 'src/components/Button.tsx');
  check(
    'one-click folder grant scopes to the folder',
    !!grant && String(grant.match?.path ?? '').startsWith('^src/components/'),
    JSON.stringify(grant)
  );

  // --- cost metering ---
  const prices = { 'claude-sonnet-5-5': { input: 3, output: 15 }, 'claude': { input: 1, output: 5 }, '*': { input: 1, output: 1 } };
  check('price lookup prefers the exact model', resolvePrice('claude-sonnet-5-5', prices)?.input === 3);
  check('price lookup falls back to a prefix', resolvePrice('claude-3-haiku', prices)?.input === 1);
  check('price lookup ends at the wildcard', resolvePrice('unknown-model', prices)?.output === 1);
  const cost = costOf('claude-sonnet-5-5', { input_tokens: 1000, output_tokens: 1000 }, prices);
  check('costOf multiplies per-million prices', Math.abs(cost.usd - 0.018) < 1e-9, formatUsd(cost.usd));

  // --- system prompt: the workspace listing is opt-in via orcaDev.contextFiles ---
  const withFiles = buildSystemPrompt('', root, 'orcadev', ['src/a.ts', 'README.md']);
  check(
    'system prompt lists workspace files when asked',
    withFiles.includes('- src/a.ts\n- README.md'),
    withFiles.split('\n').length + ' lines'
  );
  check(
    'system prompt stays free of a file list by default',
    !buildSystemPrompt('', root, 'orcadev').includes('Workspace files (first')
  );

  // Optional live check: proxy + credential, no generation requested.
  const cfg = {
    apiKey: process.env.ANTHROPIC_API_KEY?.trim() || '',
    baseURL: 'https://api.anthropic.com',
    proxy: process.env.SMOKE_PROXY || undefined
  };
  if (cfg.apiKey) {
    try {
      const ids = await fetchModels(cfg);
      check('live /v1/models through proxy', ids.length > 0, ids.slice(0, 5).join(', '));
    } catch (e: any) {
      check('live /v1/models through proxy', false, e?.message || String(e));
    }
  } else {
    console.log('SKIP  live /v1/models (set ANTHROPIC_API_KEY to enable)');
  }

  const fallback = await listModels({ apiKey: 'sk-ant-bogus', baseURL: 'https://api.anthropic.com' });
  check('listModels falls back to a default list', fallback.length > 0, fallback[0]);

  // Optional end-to-end: real model call that must use the read_file tool.
  if (cfg.apiKey && process.env.SMOKE_LIVE === '1') {
    const events: any[] = [];
    const agent = new Agent(
      () => createClient(cfg),
      { ...host, approve: async () => true },
      () => ({
        model: process.env.SMOKE_MODEL || 'claude-sonnet-5-5',
        maxTokens: 512,
        maxSteps: 4,
        system: buildSystemPrompt('', root, 'orcadev'),
        policy: { default: 'allow' as const, rules: [] },
        maxRetries: 1
      }),
      (m) => events.push(m)
    );
    const started = Date.now();
    await agent.send('Read package.json with read_file and reply with only the package name, nothing else.');
    const text = events.filter((e) => e.type === 'delta').map((e) => e.text).join('');
    const tools = events.filter((e) => e.type === 'tool_start').map((e) => e.name);
    const errors = events.filter((e) => e.type === 'error').map((e) => e.text);
    check('live agent used read_file', tools.includes('read_file'), tools.join(',') || 'no tools');
    check('live agent answered with the package name', /orcadev/.test(text), text.trim().slice(0, 120));
    check('live agent finished without errors', errors.length === 0, errors.join('; ') || `done in ${Date.now() - started}ms`);
  } else {
    console.log('SKIP  live agent run (set SMOKE_LIVE=1 with a token to enable)');
  }

  console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`);
  process.exitCode = failures === 0 ? 0 : 1;
}

void main();
