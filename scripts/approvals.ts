// scripts/approvals.ts -- the manual VS Code smoke, driven by code instead of hands.
//
// Four things normally need a human in a real window. Here they are checked
// offline, against a mock streaming API and a scratch workspace:
//   1. the approval card for write_file and multi_edit: title, detail, diff, grants,
//      and the promise that nothing touches disk before the answer;
//   2. one full agent loop: model -> card -> disk -> tool_result -> answer;
//   3. a background "dev server": start, read only new output, kill the tree;
//   4. Stop: every tracked shell and its process tree dies, nothing is left behind.
//
// Run: node node_modules\esbuild\bin\esbuild scripts\approvals.ts --bundle --platform=node
//        --format=cjs --outfile=dist-test\approvals.cjs ; node dist-test\approvals.cjs
import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as path from 'path';
import { Agent } from '../src/agent';
import { createClient } from '../src/client';
import type { PermissionPolicy } from '../src/permissions';
import type { ApprovalAnswer, ApprovalRequest, ToolHost } from '../src/tools';
import { TOOLS, killAllProcesses, readTracker, resetTodos, runTool } from '../src/tools';

const MODEL = 'claude-sonnet-5-5';
const ws = process.env.APPROVALS_ROOT || path.join(process.cwd(), 'dist-test', 'approvals-ws');
const TICKER = 'ticker.js';

let failures = 0;

function check(name: string, ok: boolean, extra?: unknown): void {
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra === undefined ? '' : ' :: ' + String(extra).slice(0, 200)}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function sizeOf(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return -1;
  }
}

/**
 * Waits until a file stops growing. taskkill on Windows lands a moment after
 * the call returns, so an instant compare would report a live process.
 */
async function settle(file: string, quietMs = 500, maxMs = 6000): Promise<number> {
  const started = Date.now();
  let size = sizeOf(file);
  let quietSince = Date.now();
  while (Date.now() - started < maxMs) {
    await sleep(100);
    const now = sizeOf(file);
    if (now !== size) {
      size = now;
      quietSince = Date.now();
    } else if (Date.now() - quietSince >= quietMs) {
      return size;
    }
  }
  return size;
}

// ---------- mock of the streaming API (same wire shape as scripts/e2e.ts) ----------

function sse(res: http.ServerResponse, event: string, data: unknown): void {
  if (res.writableEnded) return;
  res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function sseHeaders(): Record<string, string> {
  return { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
}

function messageStart(): unknown {
  return {
    type: 'message_start',
    message: {
      id: 'msg_mock',
      type: 'message',
      role: 'assistant',
      model: MODEL,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 30, output_tokens: 1 }
    }
  };
}

function toolUseReply(res: http.ServerResponse, id: string, name: string, input: unknown): void {
  sse(res, 'message_start', messageStart());
  sse(res, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'tool_use', id, name, input: {} }
  });
  sse(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) }
  });
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'tool_use', stop_sequence: null },
    usage: { output_tokens: 10 }
  });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

function textReply(res: http.ServerResponse, text: string): void {
  sse(res, 'message_start', messageStart());
  sse(res, 'content_block_start', {
    type: 'content_block_start',
    index: 0,
    content_block: { type: 'text', text: '' }
  });
  sse(res, 'content_block_delta', {
    type: 'content_block_delta',
    index: 0,
    delta: { type: 'text_delta', text }
  });
  sse(res, 'content_block_stop', { type: 'content_block_stop', index: 0 });
  sse(res, 'message_delta', {
    type: 'message_delta',
    delta: { stop_reason: 'end_turn', stop_sequence: null },
    usage: { output_tokens: 6 }
  });
  sse(res, 'message_stop', { type: 'message_stop' });
  res.end();
}

interface Mock {
  port: number;
  bodies: any[];
  close: () => Promise<void>;
}

/** One throwaway HTTP server per scenario; requests are recorded for assertions. */
function startMock(handler: (body: any, index: number, res: http.ServerResponse) => void): Promise<Mock> {
  const bodies: any[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      let body: any = {};
      try {
        body = JSON.parse(raw);
      } catch {
        /* ignore malformed */
      }
      const index = bodies.length;
      bodies.push(body);
      handler(body, index, res);
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve({ port, bodies, close: () => new Promise<void>((done) => server.close(() => done())) });
    });
  });
}

// ---------- host + agent ---------------------------------------------------------

/** What the panel would have rendered: every card that was shown to the user. */
interface CardLog {
  requests: ApprovalRequest[];
}

function makeHost(log: CardLog, answer: () => ApprovalAnswer): ToolHost {
  return {
    root: () => ws,
    proxy: () => undefined,
    approve: async (req: ApprovalRequest) => {
      log.requests.push(req);
      return answer();
    }
  };
}

function makeAgent(
  port: number,
  host: ToolHost,
  sink: any[],
  policy: PermissionPolicy = { default: 'ask', rules: [] },
  maxSteps = 4
): Agent {
  return new Agent(
    () => createClient({ apiKey: 'sk-ant-mock', baseURL: `http://127.0.0.1:${port}` }),
    host,
    () => ({ model: MODEL, maxTokens: 256, maxSteps, system: 'mock system prompt', policy, maxRetries: 0 }),
    (m) => sink.push(m)
  );
}

const textOf = (events: any[], type: string): string =>
  events
    .filter((e) => e.type === type)
    .map((e) => String(e.text ?? ''))
    .join('\n');

/** The last request the model received, flattened to its content blocks. */
function blocksOf(body: any): any[] {
  return (body?.messages ?? []).flatMap((m: any) => (Array.isArray(m.content) ? m.content : []));
}

// ---------- 1. write_file: card first, disk second, full loop ---------------------

async function createThenLoop(): Promise<void> {
  const target = path.join(ws, 'notes', 'new.txt');
  const content = 'alpha\nbeta\n';

  const mock = await startMock((_body, index, res) => {
    res.writeHead(200, sseHeaders());
    if (index % 2 === 0) {
      toolUseReply(res, `toolu_write_${index}`, 'write_file', { path: 'notes/new.txt', content });
      return;
    }
    textReply(res, 'created notes/new.txt');
  });

  // 1a -- the user presses Deny. Nothing may reach disk, and the loop must survive.
  const denyLog: CardLog = { requests: [] };
  const denyEvents: any[] = [];
  await makeAgent(mock.port, makeHost(denyLog, () => ({ allow: false, reason: 'not now' })), denyEvents).send(
    'create notes/new.txt'
  );

  const card = denyLog.requests[0];
  check('write_file asks before writing', denyLog.requests.length === 1 && card?.tool === 'write_file', denyLog.requests.length);
  check('the card names what it would create', card?.title === 'Create notes/new.txt', card?.title);
  check(
    'the card says it is a new file and how big',
    /new file/.test(card?.detail ?? '') && /11 chars/.test(card?.detail ?? ''),
    card?.detail
  );
  check(
    'the card carries a diff with the new lines',
    card?.diff?.file === 'notes/new.txt' && card.diff.before === '' && /\n\+alpha\n\+beta/.test(card.diff.unified ?? ''),
    (card?.diff?.unified ?? '').split('\n').slice(0, 4).join(' / ')
  );
  check(
    'the card offers one-click grants: this path, this folder',
    card?.grants?.length === 2 &&
      /^Always allow path = notes\/new\.txt$/.test(card.grants[0].label) &&
      /^write_file: notes\/$/.test(card.grants[1].rule.note ?? ''),
    (card?.grants ?? []).map((g) => `${g.label} [${g.rule.match?.path ?? ''}]`).join(' | ')
  );
  check('a denied write leaves the disk untouched', !fs.existsSync(target));
  check('the model is told the write was declined', /user declined/.test(textOf(denyEvents, 'tool_end')), textOf(denyEvents, 'tool_end'));
  check('the denial is a tool_denied, not an error', denyEvents.some((e) => e.type === 'tool_denied' && e.reason === 'declined'));
  check('a denial does not error the loop', !denyEvents.some((e) => e.type === 'error'), textOf(denyEvents, 'error'));

  // 1b -- the same call, this time Allow once. The loop must finish end to end.
  const allowLog: CardLog = { requests: [] };
  const allowEvents: any[] = [];
  await makeAgent(mock.port, makeHost(allowLog, () => ({ allow: true })), allowEvents).send('create notes/new.txt');

  const onDisk = fs.existsSync(target) ? fs.readFileSync(target, 'utf8') : '(missing)';
  check('an allowed write creates the file with the approved text', onDisk === content, JSON.stringify(onDisk));
  check(
    'the tool reports what it wrote',
    /wrote 11 chars to notes\/new\.txt \(\+2 \/ -0 lines\)/.test(textOf(allowEvents, 'tool_end')),
    textOf(allowEvents, 'tool_end')
  );
  const result = blocksOf(mock.bodies[mock.bodies.length - 1]).find((b) => b?.type === 'tool_result');
  check(
    'the tool_result carries that text back to the model',
    result?.tool_use_id === 'toolu_write_2' && /wrote 11 chars to notes\/new\.txt/.test(String(result?.content ?? '')),
    String(result?.content ?? '')
  );
  check(
    'the loop finished with an answer',
    allowEvents.some((e) => e.type === 'done' && e.stopReason === 'end_turn'),
    allowEvents.find((e) => e.type === 'done')?.stopReason
  );
  check('two API calls per loop: tool_use, then the answer', mock.bodies.length === 4, `${mock.bodies.length} calls`);

  await mock.close();
}

// ---------- 2. multi_edit: one card for the whole batch, atomic write ------------

async function multiEditCard(): Promise<void> {
  const file = path.join(ws, 'notes', 'edit.txt');
  const original = 'one\ntwo\nthree\n';
  fs.writeFileSync(file, original, 'utf8');
  readTracker.note(file, original); // as if the model had read the file a moment ago

  const mock = await startMock((_body, index, res) => {
    res.writeHead(200, sseHeaders());
    if (index % 2 === 0) {
      toolUseReply(res, `toolu_multi_${index}`, 'multi_edit', {
        path: 'notes/edit.txt',
        edits: [
          { old_string: 'one', new_string: 'ONE' },
          { old_string: 'three', new_string: 'THREE' }
        ]
      });
      return;
    }
    textReply(res, 'edited');
  });

  const denyLog: CardLog = { requests: [] };
  await makeAgent(mock.port, makeHost(denyLog, () => ({ allow: false })), []).send('rename the first and last word');
  const card = denyLog.requests[0];
  const unified = card?.diff?.unified ?? '';
  check('multi_edit asks once for the whole batch', denyLog.requests.length === 1 && card?.tool === 'multi_edit', denyLog.requests.length);
  check('the title counts the edits', /^Multi-edit notes\/edit\.txt \(2 edits\)$/.test(card?.title ?? ''), card?.title);
  check(
    'one card shows both changes',
    unified.includes('-one') && unified.includes('+ONE') && unified.includes('-three') && unified.includes('+THREE'),
    unified.split('\n').filter((l) => /^[+-][^-+]/.test(l)).join(' / ')
  );
  check('a denied multi_edit writes nothing', fs.readFileSync(file, 'utf8') === original);

  const allowEvents: any[] = [];
  await makeAgent(mock.port, makeHost({ requests: [] }, () => ({ allow: true })), allowEvents).send(
    'rename the first and last word'
  );
  const after = fs.readFileSync(file, 'utf8');
  check('an allowed multi_edit applies every edit', after === 'ONE\ntwo\nTHREE\n', JSON.stringify(after));
  check(
    'the result counts edits and replacements',
    /edited notes\/edit\.txt: 2 edits, 2 replacement\(s\)/.test(textOf(allowEvents, 'tool_end')),
    textOf(allowEvents, 'tool_end')
  );

  await mock.close();
}

// ---------- 3. a background dev server: start, read, kill ------------------------

/**
 * Per-run log names: an interrupted run leaves a ticker behind, and a shared
 * file name would make the "did it stop writing" checks lie.
 */
const RUN = String(process.pid);
const TICK_LOG = `tick-${RUN}.log`;
const TICK2_LOG = `tick2-${RUN}.log`;

const tickNumbers = (text: string): number[] =>
  (text.match(/tick (\d+)/g) ?? []).map((s) => Number(s.slice(5)));

async function backgroundServer(): Promise<void> {
  const log: CardLog = { requests: [] };
  const host = makeHost(log, () => ({ allow: true }));
  const tick = path.join(ws, TICK_LOG);
  const command = `node ${TICKER} ${TICK_LOG}`;

  const started = await runTool('run_command', { command, background: true }, host);
  const id = /shell-\d+/.exec(started)?.[0] ?? '';
  const card = log.requests[0];
  check('run_command in the background answers at once with a shell id', /started shell-\d+/.test(started), started.split('\n')[0]);
  check('the card says it is a background shell', /background/.test(card?.detail ?? ''), card?.detail);
  check(
    'the card offers a grant for that exact command',
    card?.grants?.[0]?.label === `Always allow command = ${command}`,
    card?.grants?.[0]?.label
  );

  const first = await runTool('bash_output', { shell_id: id, wait_ms: 4000 }, host);
  const nums1 = tickNumbers(first);
  check('bash_output shows the dev server output', nums1.length > 0, first.split('\n').slice(0, 3).join(' | '));
  check('a live shell is reported as still running', /still running/.test(first), first.split('\n')[1]);

  const second = await runTool('bash_output', { shell_id: id, wait_ms: 4000 }, host);
  const nums2 = tickNumbers(second);
  check(
    'the second read shows only the new output',
    nums2.length > 0 && Math.min(...nums2) > Math.max(...nums1),
    `first ended at ${Math.max(...nums1)}, second began at ${Math.min(...nums2)}`
  );

  const killed = await runTool('bash_output', { shell_id: id, kill: true }, host);
  check('kill:true stops the shell', /killed by this call|finished/.test(killed), killed.split('\n')[1]);
  await sleep(800);
  const dead = await runTool('bash_output', { shell_id: id, wait_ms: 3000 }, host);
  check('the killed shell reports its exit', /finished/.test(dead), dead.split('\n')[1]);

  let dropped = false;
  try {
    await runTool('bash_output', { shell_id: id, wait_ms: 0 }, host);
  } catch (e: any) {
    dropped = /no background shell/.test(String(e?.message ?? e));
  }
  check('a shell that finished and was read is dropped', dropped);

  const size = await settle(tick);
  await sleep(600);
  check('the killed process tree really stops writing', size > 0 && sizeOf(tick) === size, `${size} -> ${sizeOf(tick)} bytes`);
}

// ---------- 4. Stop: every shell and its process tree dies ----------------------

async function stopKillsShells(): Promise<void> {
  const host = makeHost({ requests: [] }, () => ({ allow: true }));
  const tick = path.join(ws, TICK2_LOG);
  const started = await runTool('run_command', { command: `node ${TICKER} ${TICK2_LOG}`, background: true }, host);
  const id = /shell-\d+/.exec(started)?.[0] ?? '';
  const first = await runTool('bash_output', { shell_id: id, wait_ms: 4000 }, host);
  check('the second dev server is producing output', tickNumbers(first).length > 0, first.split('\n')[0]);

  // Exactly what the toolbar Stop button and the webview post reach.
  const agent = makeAgent(0, host, []);
  agent.stop();

  let forgotten = false;
  try {
    await runTool('bash_output', { shell_id: id, wait_ms: 0 }, host);
  } catch (e: any) {
    forgotten = /no background shell/.test(String(e?.message ?? e));
  }
  check('Stop forgets every tracked shell', forgotten);

  const size = await settle(tick);
  await sleep(700);
  check('Stop kills the shell process tree', size > 0 && sizeOf(tick) === size, `${size} -> ${sizeOf(tick)} bytes`);
  check('nothing is left to kill afterwards', killAllProcesses() === 0);
}

// ---------- 5. a saved grant means the next call is not asked again -------------

async function grantSkipsTheCard(): Promise<void> {
  const mock = await startMock((_body, index, res) => {
    res.writeHead(200, sseHeaders());
    if (index === 0) {
      toolUseReply(res, 'toolu_cmd_1', 'run_command', { command: 'node --version' });
      return;
    }
    textReply(res, 'node is there');
  });

  const log: CardLog = { requests: [] };
  const events: any[] = [];
  const policy: PermissionPolicy = {
    default: 'ask',
    rules: [{ tool: 'run_command', action: 'allow', note: 'trusted build commands' }]
  };
  // The host would deny anything it was asked: only a skipped card can pass.
  await makeAgent(mock.port, makeHost(log, () => ({ allow: false })), events, policy).send('which node is this?');

  const end = textOf(events, 'tool_end');
  check('an allow rule runs the command without a card', log.requests.length === 0 && /^v\d+\./m.test(end), end.split('\n')[0]);
  check(
    'the allow is reported with its rule',
    events.some((e) => e.type === 'tool_allowed' && /trusted build commands/.test(String(e.reason))),
    events.find((e) => e.type === 'tool_allowed')?.reason
  );
  check('the command result went back to the model', /v\d+\./.test(String(blocksOf(mock.bodies[mock.bodies.length - 1]).find((b) => b?.type === 'tool_result')?.content ?? '')));

  await mock.close();
}

// ---------- scratch workspace + entry point -------------------------------------

/** A "dev server": logs a line every 60 ms and prints it, so the test can tell if it is alive. */
function tickerSource(): string {
  return [
    '// written by scripts/approvals.ts -- proves a background shell is still alive',
    "const fs = require('fs');",
    "const path = require('path');",
    "const target = path.join(__dirname, process.argv[2] || 'tick.log');",
    'let n = 0;',
    'setInterval(() => {',
    "  const line = 'tick ' + (n += 1);",
    "  fs.appendFileSync(target, line + '\\n');",
    '  console.log(line);',
    '}, 60);',
    ''
  ].join('\n');
}

async function main(): Promise<void> {
  // An interrupted run can leave a shell holding the folder, so the wipe is
  // best effort: leftover files no longer matter, every run uses its own names.
  try {
    fs.rmSync(ws, { recursive: true, force: true, maxRetries: 20, retryDelay: 150 });
  } catch {
    /* keep what is there */
  }
  fs.mkdirSync(ws, { recursive: true });
  fs.writeFileSync(path.join(ws, TICKER), tickerSource(), 'utf8');
  readTracker.clear();
  resetTodos();

  check('the registry is still the twelve tools', TOOLS.length === 12, TOOLS.map((t) => t.name).join(','));

  try {
    await createThenLoop();
    await multiEditCard();
    await backgroundServer();
    await stopKillsShells();
    await grantSkipsTheCard();
  } finally {
    killAllProcesses();
  }

  console.log(failures ? `\n${failures} CHECK(S) FAILED` : '\nALL CHECKS PASSED');
  process.exit(failures ? 1 : 0);
}

void main();
