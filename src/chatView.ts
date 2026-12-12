// chatView.ts -- the webview panel: renders the conversation, collects approvals.
import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import type Anthropic from '@anthropic-ai/sdk';
import { Agent } from './agent';
import { createClient, listModels, CREDENTIAL_KEY } from './client';
import { buildSystemPrompt } from './prompt';
import { ApprovalRequest, ApprovalAnswer, DiffPreview, PermissionGrantOption, ToolHost } from './tools';
import { PermissionAction, PermissionPolicy, PermissionRule, parseRules } from './permissions';
import { PriceTable, parsePrices } from './cost';

export interface Auth {
  apiKey?: string;
}

/** Never worth spending prompt tokens on. */
const CONTEXT_EXCLUDE =
  '**/{node_modules,.git,dist,out,build,.next,.venv,venv,__pycache__,.vscode-test,coverage,.cache}/**';

/** First lines of the unified diff, small enough for the panel card. */
function previewOf(diff?: DiffPreview): string | undefined {
  if (!diff) return undefined;
  const text = diff.unified ?? '';
  if (!text) return '(no textual difference)';
  const lines = text.split(/\r?\n/);
  const head = lines.slice(0, 40).join('\n');
  return lines.length > 40 ? `${head}\n... +${lines.length - 40} more lines (open the diff)` : head;
}

export class ChatView implements vscode.WebviewViewProvider, ToolHost {
  public static readonly viewType = 'orcaDev.chat';

  private view?: vscode.WebviewView;
  private client?: Anthropic;
  private agent?: Agent;
  private pending = new Map<string, (answer: ApprovalAnswer) => void>();
  private pendingReq = new Map<string, ApprovalRequest>();
  /** Session-wide "allow everything"; cleared at the start of every message. */
  private approveAll = false;
  /** Short file list the system prompt is built from (see orcaDev.contextFiles). */
  private contextSnapshot: string[] = [];
  /** Config problems are reported once per change, not once per agent step. */
  private readonly warned = new Set<string>();

  constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly getAuth: () => Promise<Auth>
  ) {}

  // ---------- webview bootstrap ----------

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(this.ctx.extensionUri, 'media')]
    };
    view.webview.html = this.html(view.webview);
    view.webview.onDidReceiveMessage((m) => void this.onMessage(m));
    // A closed panel can never answer a prompt, so nothing may stay waiting.
    view.onDidDispose(() => {
      if (this.view === view) this.view = undefined;
      this.settlePending('panel closed');
    });
    void this.refresh(true);
  }

  /** Recreates the client/agent (after a settings or credential change). */
  async refresh(resetConversation = false): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('orcaDev');
    const auth = await this.getAuth();
    const model = cfg.get<string>('model') || 'claude-sonnet-5-5';

    this.client = createClient({
      apiKey: auth.apiKey,
      baseURL: cfg.get<string>('baseUrl') || 'https://api.anthropic.com',
      proxy: cfg.get<string>('proxy') || undefined
    });

    if (!this.agent || resetConversation) {
      this.agent = new Agent(
        () => this.client!,
        this,
        () => this.agentConfig(),
        (msg) => this.post(msg)
      );
    }
    // Settings were re-read: let previously reported problems be reported again.
    this.warned.clear();
    this.contextSnapshot = await this.snapshotFiles(cfg.get<number>('contextFiles') ?? 40);
    this.post({
      type: 'init',
      model,
      hasCredential: !!auth.apiKey,
      needsOnboarding: !this.ctx.globalState.get<boolean>('orcadev.onboarded')
    });
  }

  newSession(): void {
    this.agent?.reset();
    this.approveAll = false;
    // The panel drops the cards on reset, so unanswered prompts must fail closed.
    this.settlePending('new session');
    this.post({ type: 'reset' });
  }

  stop(): void {
    this.agent?.stop();
    // An open approval prompt must not leave the loop hanging.
    this.settlePending('stopped');
  }

  /** Answers every open approval with "no" and forgets them. */
  private settlePending(reason: string): void {
    for (const resolve of this.pending.values()) resolve({ allow: false, reason });
    this.pending.clear();
    this.pendingReq.clear();
  }

  // ---------- ToolHost ----------

  root(): string {
    const ws = vscode.workspace.workspaceFolders?.[0];
    return ws ? ws.uri.fsPath : process.cwd();
  }

  proxy(): string | undefined {
    return vscode.workspace.getConfiguration('orcaDev').get<string>('proxy') || undefined;
  }

  /** Lets run_command and web_fetch react to Stop immediately. */
  signal(): AbortSignal | undefined {
    return this.agent?.toolSignal;
  }

  /** Configuration is re-read on every step, so a repeated complaint is noise. */
  private warnOnce(text: string): void {
    if (this.warned.has(text)) return;
    this.warned.add(text);
    this.post({ type: 'notice', text });
  }

  /** Short, sorted file list for the system prompt; failures are not fatal. */
  private async snapshotFiles(limit: number): Promise<string[]> {
    if (!limit || limit <= 0) return [];
    const root = this.root();
    try {
      const found = await vscode.workspace.findFiles('**/*', CONTEXT_EXCLUDE, limit);
      return found
        .map((uri) => path.relative(root, uri.fsPath).split(path.sep).join('/'))
        .filter((rel) => !!rel && !rel.startsWith('..'))
        .sort();
    } catch {
      return [];
    }
  }

  /** The policy the agent consults before every mutating call. */
  policy(): PermissionPolicy {
    const cfg = vscode.workspace.getConfiguration('orcaDev');
    const raw = String(cfg.get<string>('permissions.default') || 'ask');
    const action: PermissionAction = raw === 'allow' || raw === 'deny' ? raw : 'ask';
    const { rules, errors } = parseRules(cfg.get('permissions.rules'));
    if (errors.length) this.warnOnce(`Permission rules: ${errors.join('; ')}`);
    // autoApprove stays supported, but only as one explicit blanket allow.
    const blanket = cfg.get<boolean>('autoApprove') === true;
    return { default: blanket ? 'allow' : action, rules };
  }

  pricing(): PriceTable {
    const { table, errors } = parsePrices(vscode.workspace.getConfiguration('orcaDev').get('pricing'));
    if (errors.length) this.warnOnce(`Pricing: ${errors.join('; ')}`);
    return table;
  }

  approve = async (req: ApprovalRequest): Promise<ApprovalAnswer> => {
    if (this.approveAll) return { allow: true };
    if (vscode.workspace.getConfiguration('orcaDev').get<boolean>('autoApprove') === true) return { allow: true };
    // Nothing can answer without a panel: fail closed instead of waiting forever.
    if (!this.view) return { allow: false, reason: 'the OrcaDev panel is closed' };

    if (req.diff) void this.showDiff(this.ctx, req.diff);

    return await new Promise<ApprovalAnswer>((resolve) => {
      this.pending.set(req.id, resolve);
      this.pendingReq.set(req.id, req);
      this.post({
        type: 'approval',
        id: req.id,
        tool: req.tool,
        title: req.title,
        detail: req.detail,
        hasDiff: !!req.diff,
        preview: previewOf(req.diff),
        grants: (req.grants ?? []).map((g: PermissionGrantOption) => g.label)
      });
    });
  };

  /** Writes a one-click grant into settings so the next call is not asked again. */
  private async persistRule(rule: PermissionRule): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('orcaDev');
    const current = cfg.get<any[]>('permissions.rules');
    const list = Array.isArray(current) ? current : [];
    const next = [...list, { tool: rule.tool, match: rule.match, action: rule.action, note: rule.note }];
    const target = vscode.workspace.workspaceFolders?.length
      ? vscode.ConfigurationTarget.Workspace
      : vscode.ConfigurationTarget.Global;
    try {
      await cfg.update('permissions.rules', next, target);
      this.post({ type: 'notice', text: `Saved permission rule: ${rule.note ?? rule.tool}` });
    } catch (e: any) {
      this.post({ type: 'notice', text: `Could not save the permission rule: ${e?.message ?? e}` });
    }
  }

  // ---------- internals ----------

  private agentConfig() {
    const cfg = vscode.workspace.getConfiguration('orcaDev');
    return {
      model: cfg.get<string>('model') || 'claude-sonnet-5-5',
      maxTokens: cfg.get<number>('maxTokens') || 8192,
      maxSteps: cfg.get<number>('maxSteps') || 25,
      maxRetries:
        typeof cfg.get<number>('maxRetries') === 'number' ? (cfg.get<number>('maxRetries') as number) : 2,
      policy: this.policy(),
      pricing: this.pricing(),
      system: buildSystemPrompt(
        cfg.get<string>('systemPrompt') || '',
        this.root(),
        vscode.workspace.workspaceFolders?.[0]?.name || '',
        this.contextSnapshot
      )
    };
  }

  private post(msg: unknown): void {
    this.view?.webview.postMessage(msg);
  }

  private async onMessage(m: any): Promise<void> {
    switch (m?.type) {
      case 'ready':
        await this.refresh();
        this.post({ type: 'root', root: this.root() });
        break;

      case 'send': {
        const text = String(m.text ?? '').trim();
        if (!text) break;
        if (!this.agent) await this.refresh();
        if (!this.client) break;
        this.approveAll = false;
        this.post({ type: 'user', text });
        await this.agent!.send(text);
        break;
      }

      case 'stop':
        this.stop();
        break;

      case 'newSession':
        this.newSession();
        break;

      case 'approval': {
        const id = String(m.id);
        const resolve = this.pending.get(id);
        const req = this.pendingReq.get(id);
        if (!resolve) break;
        this.pending.delete(id);
        this.pendingReq.delete(id);

        const decision = String(m.decision ?? 'deny');
        if (decision === 'allow') {
          resolve({ allow: true });
        } else if (decision === 'allow_session') {
          this.approveAll = true;
          resolve({ allow: true });
        } else if (decision === 'allow_grant') {
          const grant = req?.grants?.[Number(m.grant ?? 0)];
          if (grant) await this.persistRule(grant.rule);
          resolve({ allow: true });
        } else {
          resolve({ allow: false, reason: m.reason ? String(m.reason) : undefined });
        }
        break;
      }

      case 'openSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', 'orcaDev');
        break;

      case 'setKey':
        await vscode.commands.executeCommand('orcaDev.setApiKey');
        break;

      case 'onboardKey': {
        const key = String(m.key ?? '').trim();
        if (key.length < 10) {
          this.post({ type: 'onboardError', text: 'Key looks too short.' });
          break;
        }
        await this.ctx.secrets.store(CREDENTIAL_KEY, key);
        await this.refresh(true);
        await this.sendModelOptions();
        break;
      }

      case 'onboardModelsRequest':
        await this.sendModelOptions();
        break;

      case 'onboardModel': {
        const model = String(m.model ?? '').trim();
        if (!model) break;
        await vscode.workspace.getConfiguration('orcaDev').update('model', model, vscode.ConfigurationTarget.Global);
        await this.ctx.globalState.update('orcadev.onboarded', true);
        await this.refresh();
        this.post({ type: 'notice', text: `Engine set: ${model}` });
        break;
      }

      case 'onboardSkip':
        await this.ctx.globalState.update('orcadev.onboarded', true);
        await this.refresh();
        break;
    }
  }

  /** Model options for the first-run engine picker: live list, curated fallback. */
  private async sendModelOptions(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('orcaDev');
    const auth = await this.getAuth();
    const models = await listModels({
      apiKey: auth.apiKey,
      baseURL: cfg.get<string>('baseUrl') || 'https://api.anthropic.com',
      proxy: cfg.get<string>('proxy') || undefined
    });
    this.post({ type: 'onboardModels', models, current: cfg.get<string>('model') || 'claude-sonnet-5-5' });
  }

  private async showDiff(ctx: vscode.ExtensionContext, d: DiffPreview): Promise<void> {
    try {
      const dir = path.join(ctx.globalStorageUri.fsPath, 'diffs');
      fs.mkdirSync(dir, { recursive: true });
      const before = path.join(dir, 'before.txt');
      const after = path.join(dir, 'after.txt');
      fs.writeFileSync(before, d.before, 'utf8');
      fs.writeFileSync(after, d.after, 'utf8');
      await vscode.commands.executeCommand(
        'vscode.diff',
        vscode.Uri.file(before),
        vscode.Uri.file(after),
        `OrcaDev: ${d.file} (${d.before ? 'modified' : 'new file'})`
      );
    } catch {
      // the diff preview is a convenience only
    }
  }

  private html(webview: vscode.Webview): string {
    const media = (f: string) =>
      webview.asWebviewUri(vscode.Uri.joinPath(this.ctx.extensionUri, 'media', f)).toString();
    const nonce = Array.from({ length: 24 }, () => Math.floor(Math.random() * 36).toString(36)).join('');
    return `<!DOCTYPE html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<link rel="stylesheet" href="${media('style.css')}" />
<title>OrcaDev</title>
</head>
<body>
  <header class="bar">
    <span class="brand">orca<span class="brand-dot">·</span>dev</span>
    <span id="model" class="model" title="Model">—</span>
    <span class="spacer"></span>
    <button id="newBtn" class="icon-btn" title="New chat">+</button>
    <button id="stopBtn" class="icon-btn" title="Stop" disabled>&#9632;</button>
  </header>
  <main id="log" class="log"></main>
  <footer class="composer">
    <textarea id="input" rows="3" placeholder="Ask something... Enter to send, Shift+Enter for a new line"></textarea>
    <div class="row">
      <span id="status" class="status">ready</span>
      <span class="spacer"></span>
      <button id="sendBtn" class="send">Send</button>
    </div>
  </footer>
  <script nonce="${nonce}" src="${media('main.js')}"></script>
</body>
</html>`;
  }
}
