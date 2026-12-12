// main.js -- webview UI, plain DOM, no framework.
const vscode = acquireVsCodeApi();

const logEl = document.getElementById('log');
const inputEl = document.getElementById('input');
const sendBtn = document.getElementById('sendBtn');
const stopBtn = document.getElementById('stopBtn');
const newBtn = document.getElementById('newBtn');
const statusEl = document.getElementById('status');
const modelEl = document.getElementById('model');

let assistant = null; // { wrap, bubble, raw }
let toolCards = new Map();
let busy = false;

const post = (m) => vscode.postMessage(m);

function el(tag, cls, text) {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text !== undefined) node.textContent = text;
  return node;
}

function setBusy(v) {
  busy = v;
  stopBtn.disabled = !v;
  sendBtn.disabled = v;
  statusEl.textContent = v ? 'thinking...' : 'ready';
}

function setStatus(text) {
  statusEl.textContent = text;
}

function fmtTokens(n) {
  const v = Number(n) || 0;
  if (v < 1000) return String(v);
  if (v < 1e6) return (v / 1000).toFixed(v < 10000 ? 2 : 1) + 'k';
  return (v / 1e6).toFixed(2) + 'M';
}

function fmtUsd(v) {
  const n = Number(v) || 0;
  if (n <= 0) return '$0';
  if (n < 0.01) return '$' + n.toFixed(5);
  if (n < 1) return '$' + n.toFixed(4);
  return '$' + n.toFixed(2);
}

function scrollDown() {
  logEl.scrollTop = logEl.scrollHeight;
}

function newAssistant() {
  const wrap = el('div', 'msg msg-assistant');
  const bubble = el('div', 'bubble');
  wrap.appendChild(bubble);
  logEl.appendChild(wrap);
  assistant = { wrap, bubble, raw: '' };
  scrollDown();
  return assistant;
}

// Minimal formatting: fenced code blocks + inline `code`, everything else as text.
function renderRich(container, text) {
  container.textContent = '';
  const parts = String(text).split('```');
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const body = part.replace(/^[\w+.-]*\r?\n/, '');
      const pre = el('pre', 'pre', body.replace(/\s+$/, ''));
      container.appendChild(pre);
      return;
    }
    if (!part) return;
    const span = document.createElement('span');
    part.split(/(`[^`\n]+`)/g).forEach((chunk) => {
      if (/^`[^`\n]+`$/.test(chunk)) {
        span.appendChild(el('code', '', chunk.slice(1, -1)));
      } else if (chunk) {
        span.appendChild(document.createTextNode(chunk));
      }
    });
    container.appendChild(span);
  });
}

function summarizeInput(input) {
  if (!input || typeof input !== 'object') return '';
  const keys = ['path', 'command', 'pattern', 'url'];
  for (const k of keys) {
    if (typeof input[k] === 'string') return String(input[k]).slice(0, 120);
  }
  return '';
}

function addUser(text) {
  const wrap = el('div', 'msg msg-user');
  const bubble = el('div', 'bubble', text);
  wrap.appendChild(bubble);
  logEl.appendChild(wrap);
  assistant = null;
  scrollDown();
}

function addError(text) {
  const node = el('div', 'error-line', text);
  logEl.appendChild(node);
  scrollDown();
}

/** Small inline note: policy decisions, retries, saved rules. */
function addNotice(text, kind) {
  if (!text) return;
  const node = el('div', kind === 'warn' ? 'notice notice-warn' : 'notice', text);
  logEl.appendChild(node);
  scrollDown();
}

// ---------- first-run engine onboarding: key, then model ----------
let onboardState = null;

function onboardWrap(title, detail) {
  const wrap = el('div', 'onboard');
  wrap.appendChild(el('div', 'title', title));
  if (detail) wrap.appendChild(el('div', 'detail', detail));
  logEl.appendChild(wrap);
  scrollDown();
  return wrap;
}

function addKeyCard() {
  const wrap = onboardWrap('Welcome to OrcaDev', 'Pick the engine: your API key, then the model.');
  const input = el('input');
  input.type = 'password';
  input.placeholder = 'sk-ant-api03-...';
  wrap.appendChild(input);
  const actions = el('div', 'actions');
  const save = el('button', 'primary', 'Save key');
  save.addEventListener('click', () => {
    const key = input.value.trim();
    if (!key) return;
    save.disabled = true;
    post({ type: 'onboardKey', key });
  });
  const skip = el('button', 'ghost', 'Skip for now');
  skip.addEventListener('click', () => post({ type: 'onboardSkip' }));
  actions.appendChild(save);
  actions.appendChild(skip);
  wrap.appendChild(actions);
  input.focus();
}

function addModelCard(models, current) {
  document.querySelectorAll('.onboard').forEach((n) => n.remove());
  const wrap = onboardWrap('Choose the model', 'Live /v1/models list, curated fallback when the API is unreachable.');
  const sel = el('select');
  (models || []).forEach((id) => {
    const o = el('option');
    o.value = id;
    o.textContent = id;
    if (id === current) o.selected = true;
    sel.appendChild(o);
  });
  wrap.appendChild(sel);
  const actions = el('div', 'actions');
  const use = el('button', 'primary', 'Use this model');
  use.addEventListener('click', () => {
    use.disabled = true;
    post({ type: 'onboardModel', model: sel.value });
  });
  const skip = el('button', 'ghost', 'Skip for now');
  skip.addEventListener('click', () => post({ type: 'onboardSkip' }));
  actions.appendChild(use);
  actions.appendChild(skip);
  wrap.appendChild(actions);
}

function addHint() {
  const wrap = el('div', 'hint');
  wrap.appendChild(document.createTextNode('No API key yet. Run the command: '));
  const b1 = el('code', '', 'OrcaDev: Set API Key');
  wrap.appendChild(b1);
  wrap.appendChild(document.createTextNode(' — or press the button.'));
  const box = el('div');
  box.style.marginTop = '8px';
  const btn = el('button', 'primary', 'Set API key');
  btn.addEventListener('click', () => post({ type: 'setKey' }));
  box.appendChild(btn);
  wrap.appendChild(box);
  logEl.appendChild(wrap);
}

function addToolCard(id, name, input) {
  const wrap = el('div', 'tool');
  const head = el('div', 'tool-head');
  const state = el('span', 'state', '...');
  head.appendChild(state);
  head.appendChild(el('span', 'name', ' ' + name));
  const summary = summarizeInput(input);
  if (summary) head.appendChild(document.createTextNode('  ' + summary));

  const body = el('div', 'tool-body');
  body.style.display = 'none';
  head.addEventListener('click', () => {
    body.style.display = body.style.display === 'none' ? 'block' : 'none';
  });

  wrap.appendChild(head);
  wrap.appendChild(body);
  logEl.appendChild(wrap);
  toolCards.set(id, { wrap, state, body });
  scrollDown();
}

function finishTool(id, ok, text) {
  const card = toolCards.get(id);
  if (!card) return;
  card.state.textContent = ok ? 'OK' : 'ERR';
  card.state.className = ok ? 'state state-ok' : 'state state-err';
  card.body.appendChild(el('pre', 'pre', String(text).slice(0, 8000)));
  scrollDown();
}

function addApproval(m) {
  const wrap = el('div', 'approval');
  wrap.appendChild(el('div', 'title', m.title));
  if (m.detail) wrap.appendChild(el('div', 'detail', m.detail));
  if (m.preview) {
    const pre = el('pre', 'pre preview', m.preview);
    wrap.appendChild(pre);
  }
  if (m.hasDiff) wrap.appendChild(el('div', 'detail', 'full diff opened in the editor'));

  const actions = el('div', 'actions');
  const decide = (label, cls, decision, grant) => {
    const b = el('button', cls, label);
    b.addEventListener('click', () => {
      post({ type: 'approval', id: m.id, decision, grant });
      actions.remove();
      wrap.appendChild(el('div', 'detail', decision === 'deny' ? 'declined' : 'approved'));
    });
    return b;
  };
  actions.appendChild(decide('Allow once', 'primary', 'allow'));
  (Array.isArray(m.grants) ? m.grants : []).forEach((label, index) => {
    actions.appendChild(decide(label, 'ghost', 'allow_grant', index));
  });
  actions.appendChild(decide('Allow for this chat', 'ghost', 'allow_session'));
  actions.appendChild(decide('Deny', 'danger', 'deny'));
  wrap.appendChild(actions);
  logEl.appendChild(wrap);
  scrollDown();
}

// ---------- host messages ----------

window.addEventListener('message', (event) => {
  const m = event.data || {};
  switch (m.type) {
    case 'init':
      modelEl.textContent = m.model || '—';
      document.querySelectorAll('.onboard').forEach((n) => n.remove());
      if (m.needsOnboarding && !m.hasCredential) {
        onboardState = 'key';
        addKeyCard();
      } else if (m.needsOnboarding && m.hasCredential) {
        onboardState = 'model';
        post({ type: 'onboardModelsRequest' });
      } else {
        onboardState = null;
        if (!m.hasCredential) addHint();
      }
      break;

    case 'root':
      statusEl.title = m.root || '';
      break;

    case 'user':
      addUser(m.text);
      setBusy(true);
      break;

    case 'delta': {
      const a = assistant || newAssistant();
      a.raw += m.text;
      a.bubble.textContent = a.raw;
      scrollDown();
      break;
    }

    case 'tool_start':
      addToolCard(m.id, m.name, m.input);
      break;

    case 'tool_end':
      finishTool(m.id, m.ok, m.text);
      break;

    case 'approval':
      addApproval(m);
      break;

    case 'usage': {
      const u = m.usage || {};
      const extra = m.stopReason === 'max_tokens' ? ' · cut off at max_tokens' : '';
      const spent = m.cost && m.cost.usd > 0 ? ` · ${fmtUsd(m.cost.usd)}` : '';
      const total = m.totals ? ` · session ${fmtUsd(m.totals.usd)} / ${fmtTokens(m.totals.input + m.totals.output)} tok` : '';
      setStatus(`step ${m.step} · in ${fmtTokens(u.input_tokens)} · out ${fmtTokens(u.output_tokens)}${spent}${total}${extra}`);
      break;
    }

    case 'retry':
      setStatus(`retrying ${m.attempt}/${m.of} in ${Math.round((m.waitMs || 0) / 100) / 10}s...`);
      addNotice(`Provider was busy (${m.reason}). Retry ${m.attempt}/${m.of}.`, 'warn');
      break;

    case 'tool_denied': {
      const card = toolCards.get(m.id);
      if (card) {
        card.state.textContent = 'DENIED';
        card.state.className = 'state state-warn';
      }
      addNotice(
        m.reason === 'declined'
          ? 'You declined this call.'
          : `Blocked by the permission policy: ${m.reason}`,
        'warn'
      );
      break;
    }

    case 'tool_allowed':
      addNotice(`Auto-approved by rule: ${m.reason}`, 'muted');
      break;

    case 'notice':
      addNotice(m.text, 'muted');
      break;

    case 'done':
      if (assistant) renderRich(assistant.bubble, assistant.raw);
      assistant = null;
      setBusy(false);
      break;

    case 'stopped':
      if (assistant) renderRich(assistant.bubble, assistant.raw + '\n\n[stopped]');
      assistant = null;
      setBusy(false);
      break;

    case 'error':
      addError(m.text);
      setBusy(false);
      break;

    case 'onboardModels':
      onboardState = 'model';
      addModelCard(m.models, m.current);
      break;

    case 'onboardError': {
      const wrap = document.querySelector('.onboard');
      if (wrap) {
        wrap.appendChild(el('div', 'detail', String(m.text || '')));
        const btn = wrap.querySelector('button.primary');
        if (btn) btn.disabled = false;
      }
      break;
    }

    case 'reset':
      logEl.textContent = '';
      toolCards.clear();
      assistant = null;
      setBusy(false);
      if (onboardState === 'key') addKeyCard();
      else if (onboardState === 'model') post({ type: 'onboardModelsRequest' });
      break;
  }
});

// ---------- wiring ----------

function submit() {
  const text = inputEl.value.trim();
  if (!text || busy) return;
  inputEl.value = '';
  post({ type: 'send', text });
}

sendBtn.addEventListener('click', submit);

newBtn.addEventListener('click', () => {
  if (busy) return;
  post({ type: 'newSession' });
});

stopBtn.addEventListener('click', () => {
  post({ type: 'stop' });
  setStatus('stopping...');
});

inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submit();
  }
});

inputEl.focus();
post({ type: 'ready' });


