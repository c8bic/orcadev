# OrcaDev

An AI coding agent panel for VS Code. Chat with a model, let it read your project, edit files and run commands — with a diff preview and an approval prompt for every write and every command.

Bring your own **Anthropic API key**. OrcaDev talks to the API directly; it does not use any other tool's login.

> OrcaDev is an independent, community project. It is not affiliated with, endorsed by or sponsored by Anthropic. "Claude" and "Anthropic" are trademarks of their owners and are used only to describe compatibility.
>
> *Русская версия — ниже.*

## Features

- Chat panel in the activity bar with streaming answers.
- Agent loop: the model calls a tool, OrcaDev runs it, returns the result, and the model continues (up to `orcaDev.maxSteps` steps; **Stop** aborts the request, the running command and its whole process tree).
- Twelve tools: read (`read_file`), list (`list_dir`), `glob`, `grep`, ranked search (`search_codebase`), `edit_file`, `multi_edit`, `write_file`, `todo_write`, `run_command`, `bash_output`, `web_fetch`. `docs/VISION.md` sets twelve as the hard ceiling.
- Approvals: **Allow once** / one-click **always** grants (that exact value, or that folder) / **Deny**. A before/after diff opens in the editor before a file is written, and a denied call is not repeated by the model.
- Permission matrix instead of one global switch: `orcaDev.permissions.default` plus ordered regex rules in `orcaDev.permissions.rules`. A `deny` rule always wins, and an unmatched call is never allowed silently.
- Safe editing: `edit_file` touches one exact block, `multi_edit` applies several blocks to one file atomically, `write_file` creates a file or replaces it whole. Every change is refused when the file was never read or changed on disk since it was read.
- Long-running processes: `run_command` with `background: true` returns a shell id at once; `bash_output` reads new output, and `bash_output` with `kill: true` stops the process tree.
- Paths are limited to the workspace root: `..`, absolute paths outside it and symlinks pointing out are rejected.
- `web_fetch` is SSRF-guarded: only public hosts, and every redirect hop is checked again (loopback, private ranges, link-local and IPv4 smuggled inside IPv6 are refused).
- `429` / `5xx` / overloaded answers are retried with exponential backoff (`orcaDev.maxRetries`). Each step reports token usage, and a cost line appears once `orcaDev.pricing` is set.
- Long sessions stay affordable: old tool output is compacted instead of being resent verbatim on every step.
- Your API key is stored in VS Code SecretStorage — never in `settings.json`, never logged.
- Optional HTTP proxy and custom API base URL.
- Model picker backed by `GET /v1/models` (falls back to a built-in list).

## Getting started

1. Install the extension and open a folder (a trusted workspace is required).
2. Run **OrcaDev: Set API Key** from the Command Palette and paste your key (`sk-ant-api03-...`). Alternatively set the `ANTHROPIC_API_KEY` environment variable before starting VS Code.
3. Optionally run **OrcaDev: Choose Model**.
4. Open the OrcaDev icon in the activity bar and start chatting.

## Settings

| Setting | Default | Meaning |
|---|---|---|
| `orcaDev.model` | `claude-sonnet-5-5` | Model id (use *Choose Model* for the real list) |
| `orcaDev.baseUrl` | `https://api.anthropic.com` | API base URL (your own gateway, if any) |
| `orcaDev.proxy` | empty | HTTP proxy for API requests, e.g. `http://127.0.0.1:3128` |
| `orcaDev.maxTokens` | `8192` | Max tokens per model response |
| `orcaDev.maxSteps` | `25` | Max agent steps per message |
| `orcaDev.contextFiles` | `40` | Workspace files listed in the system prompt (0 = off) |
| `orcaDev.autoApprove` | `false` | Shorthand for `permissions.default = allow` (**dangerous**: allows commands without asking) |
| `orcaDev.permissions.default` | `ask` | What an unmatched tool call gets: `ask`, `allow` or `deny` |
| `orcaDev.permissions.rules` | `[]` | Ordered rules, e.g. `{ "tool": "edit_file", "match": { "path": "^src/" }, "action": "allow" }`; `deny` wins, `match` values are regular expressions |
| `orcaDev.pricing` | `{}` | USD per million tokens, e.g. `{ "claude-sonnet-5-5": { "input": 3, "output": 15 } }`; empty hides the cost line |
| `orcaDev.maxRetries` | `2` | Extra attempts for `429` / `5xx` / overloaded responses |
| `orcaDev.systemPrompt` | empty | Extra instructions appended to the system prompt |

**OrcaDev: Edit Permission Rules** and **OrcaDev: Edit Pricing** open these settings directly.

## Security and privacy

- `run_command` runs an **arbitrary** shell command (PowerShell on Windows, `/bin/bash` or `/bin/sh` elsewhere) in the workspace root. Approve commands only when you understand them. `orcaDev.autoApprove` removes the only safeguard.
- Writes: `edit_file` touches only the named text, `multi_edit` applies several changes atomically, `write_file` creates a file or replaces it whole. A diff is shown first and you can deny it. An edit to a file the model has not read, or that changed since it read it, is refused.
- A `deny` rule in `orcaDev.permissions.rules` beats every `allow` rule and the default action.
- `web_fetch` resolves the host and refuses non-public addresses before opening a socket, then re-checks every redirect hop. The proxy, if configured, is not consulted for blocked hosts.
- **Stop** kills the request and the whole child process tree (Windows: `taskkill /T /F`; elsewhere: the process group), and the extension deactivates without leftovers.
- Command timeout is 600 s (foreground); output is truncated at 200,000 characters per stream, file reads at 60,000 characters.
- OrcaDev is disabled in untrusted workspaces and virtual workspaces.
- Your prompts, the files the model reads and tool output are sent to the API endpoint you configure (Anthropic by default). Do not use OrcaDev on code you are not allowed to send there.
- OrcaDev has no telemetry and sends nothing anywhere else.
- You are responsible for your API usage costs.

## Known limitations

- Anthropic models only. No MCP client, no multi-agent mode. Background work is limited to shell commands (`run_command` + `bash_output`).
- `search_codebase` ranks files by plain-word frequency; it is not embedding-based semantic search. Use it to find the right file, then `read_file`.
- Conversation history lives in memory and is lost when the window reloads.
- Diffs are shown as before/after temporary files, not as a patch in the source-control tree.

## Development

```bash
npm install
node esbuild.mjs            # build dist/extension.js
```

Press **F5** with the folder open to start an Extension Development Host.

Checks that need no VS Code and no network:

```bash
npm run typecheck           # tsc --noEmit
npm run e2e                 # agent loop against a local mock API: ALL CHECKS PASSED
npm run approvals           # approval cards, deny/allow, background shell, Stop
npm run smoke               # tool behaviour against a temp workspace (no API calls)
npm run ssrf                # URL/SSRF guard, offline resolver
npm run activate            # build + real activation with a stubbed vscode module
```

Optional live check (spends tokens): set `ANTHROPIC_API_KEY` plus `SMOKE_LIVE=1` and run `npm run smoke`.

Build a `.vsix`:

```bash
npm run package             # produces orcadev-<version>.vsix
code --install-extension orcadev-<version>.vsix --force
```

## License

MIT — see [LICENSE](LICENSE).

---

# OrcaDev (по-русски)

Панель AI-агента для VS Code: чат с моделью, агент читает проект, правит файлы и запускает команды. Перед каждой записью — diff, перед каждой командой — подтверждение.

Нужен ваш **API-ключ Anthropic**. Расширение обращается к API напрямую и не использует вход других программ.

## Возможности

- Панель чата в activity bar, ответ приходит потоком.
- Цикл агента: модель вызывает инструмент → OrcaDev выполняет → результат уходит модели (до `orcaDev.maxSteps` шагов, **Stop** прерывает и запрос, и запущенную команду вместе с деревом процессов).
- Инструменты (двенадцать): чтение (`read_file`), обзор (`list_dir`), `glob`, `grep`, ранжированный поиск (`search_codebase`), `edit_file`, `multi_edit`, `write_file`, `todo_write`, `run_command`, `bash_output`, `web_fetch`. Двенадцать — жёсткий потолок из `docs/VISION.md`.
- Подтверждения: **Allow once** / одноразовая постоянная выдача (точное значение или папка) / **Deny**; перед записью открывается diff, а отклонённый вызов модель не повторяет.
- Матрица разрешений вместо одного переключателя: `orcaDev.permissions.default` и упорядоченные правила-регулярки в `orcaDev.permissions.rules`; правило `deny` важнее всех, а вызов без совпадения никогда не разрешается молча.
- Безопасное редактирование: `edit_file` меняет один точный блок, `multi_edit` применяет несколько блоков к одному файлу атомарно, `write_file` создаёт файл или заменяет его целиком; любая правка запрещена, если файл не читали или он изменился после чтения.
- Долгие процессы: `run_command` с `background: true` сразу возвращает id оболочки, `bash_output` читает новый вывод, а `bash_output` с `kill: true` останавливает дерево процессов.
- Пути ограничены корнем workspace (включая симлинки наружу).
- `web_fetch` защищён от SSRF: только публичные адреса, каждая переадресация проверяется заново.
- Ответы `429` / `5xx` / overloaded повторяются с экспоненциальной паузой (`orcaDev.maxRetries`); на каждом шаге видно расход токенов, а при заданном `orcaDev.pricing` — и стоимость.
- Длинные сессии не растут бесконечно: старый вывод инструментов сжимается, а не отправляется целиком на каждом шаге.
- Ключ хранится в SecretStorage VS Code — не в настройках и не в логах.
- Прокси и свой базовый URL API; выбор модели из `/v1/models`.

## Быстрый старт

1. Установите расширение и откройте папку (нужен доверенный workspace).
2. **OrcaDev: Set API Key** в палитре команд — вставьте ключ `sk-ant-api03-...` (или задайте переменную `ANTHROPIC_API_KEY` до запуска VS Code).
3. При желании — **OrcaDev: Choose Model**.
4. Откройте иконку OrcaDev в activity bar.

## Безопасность

- `run_command` выполняет **произвольную** команду в корне workspace. Разрешайте осознанно; `orcaDev.autoApprove` отключает единственную защиту.
- Правило `deny` в `orcaDev.permissions.rules` важнее любого `allow` и значения по умолчанию.
- `web_fetch` проверяет адрес до открытия сокета (петля, приватные диапазоны, link-local, IPv4 внутри IPv6 запрещены) и повторяет проверку на каждом редиректе.
- **Stop** завершает запрос и всё дерево дочерних процессов (Windows: `taskkill /T /F`, иначе — группа процессов); деактивация расширения не оставляет «сирот».
- Настройки разрешений: **OrcaDev: Edit Permission Rules**, цены: **OrcaDev: Edit Pricing**.
- Ваши запросы, прочитанные файлы и вывод инструментов отправляются на настроенный API (по умолчанию Anthropic). Не используйте на коде, который нельзя туда отправлять.
- Телеметрии нет. За расходы на API отвечаете вы.

## Ограничения

Только модели Anthropic; нет MCP, фоновых задач и мультиагентности; нет индексации кода; история диалога живёт в памяти и теряется при перезагрузке окна.

## Лицензия

MIT — см. [LICENSE](LICENSE).
