# Changelog

## 0.6.0

- First-run onboarding: the panel asks for the engine up front — an API key (stored in SecretStorage, never in settings), then a model picked from the live `/v1/models` list (curated fallback when the API is unreachable). The choice is persisted, "Skip for now" is always available, and the question is never repeated on later launches.
- Reliable process-tree kill on Windows: `taskkill /T /F` snapshots the tree once and misses grandchildren born during the kill (or orphaned under the dead wrapper). `killTree` now also sweeps the parent chain via CIM in two delayed passes, so `bash_output kill: true` and **Stop** really leave nothing behind — the smoke kill check and live background-shell Stop are green again.
- `docs/VISION.md` and `docs/REPORT-0.5.0.md` now live inside the repository; the README/CHANGELOG references resolve for anyone who clones.
- Repository moved to `github.com/c8bic/orcadev`; marketplace publisher id `c8bic` (display name "c8bic labs").

## 0.5.0

- Back to twelve tools, the ceiling `docs/VISION.md` (TT-1 / TT-3) sets: `read_file`, `list_dir`, `glob`, `grep`, `search_codebase`, `edit_file`, `multi_edit`, `write_file`, `todo_write`, `run_command`, `bash_output`, `web_fetch`. Folding tools together made the model guess which mode a call wanted; each tool now has one job and a schema that says so.
- `list_dir` no longer takes `pattern`: browsing a folder and matching paths are different questions, so `glob` is its own tool again.
- `search_codebase`: ranked plain-word search, no regex. Every file is scored by term hits (a file-name hit weighs twenty text hits) and the best files come back with a few matching lines instead of whole files.
- `todo_write` keeps the plan in the transcript: the whole list is sent on every call, at most one item is `in_progress`.
- `run_command` gained `background: true` for dev servers and watchers; `bash_output` returns only output the model has not seen yet, and `kill: true` stops the process tree. Stop and deactivation still kill every shell.
- The write tools keep the 0.4.0 guards: read-before-edit, a diff preview and an approval before anything reaches disk.
- New offline check `npm run approvals`: `write_file` and `multi_edit` cards (title, diff, one-click grants), a deny that leaves the disk untouched, a full allow loop with the `tool_result` echoed back to the model, a background dev server read twice then killed, **Stop** killing a running shell's process tree, and a saved allow rule running a command with no card at all.

## 0.4.0

- Six tools, not nine: `glob` folded into `list_dir` (the `pattern` argument) and `multi_edit` + `write_file` folded into `edit_file` (`old_string`/`new_string`, `edits[]`, or `content` for a whole-file write). `edit_file` changes only the named text and is refused when the target was not read in this session or changed on disk since it was read.
- Permission matrix: `orcaDev.permissions.default` (`ask` / `allow` / `deny`) plus ordered regex rules in `orcaDev.permissions.rules`. A `deny` rule always wins; an unmatched call is never allowed silently. `orcaDev.autoApprove` is now a shorthand for `permissions.default = allow`.
- Approval cards gained one-click "always" grants (that exact value, or that folder), written to the workspace settings.
- `web_fetch` is SSRF-guarded: the host is classified before a socket is opened (loopback, private, link-local, CGNAT, multicast, non-canonical IPv4, and IPv4 embedded in IPv6 via `::ffff:`, NAT64 or 6to4), and every redirect hop is re-checked.
- Retries with exponential backoff for `429` / `5xx` / overloaded answers (`orcaDev.maxRetries`, default 2), with a visible "retry n/m" notice; the SDK's own retry loop is disabled so the policy lives in one place.
- Cost metering: each step reports token usage and, when `orcaDev.pricing` is set, a per-step and running cost.
- Context compaction: old tool output is shortened and the oldest turns are dropped once the history grows, instead of resending everything on every step.
- **Stop** (and extension deactivation) kills the whole child process tree, not just the shell.
- `run_command` now uses PowerShell explicitly on Windows (`-NoProfile -NonInteractive -ExecutionPolicy Bypass`) and `/bin/bash` / `/bin/sh -lc` elsewhere.
- Fail-closed approvals: a closed panel, a new session or Stop answers every open prompt with "no", so the agent loop can never hang.
- `orcaDev.contextFiles` now really lists workspace files in the system prompt; invalid permission/pricing settings are reported once per change instead of once per step.
- Path resolution resolves symlinks (the nearest existing parent) while still allowing brand-new files.
- New commands: **OrcaDev: Edit Permission Rules**, **OrcaDev: Edit Pricing**.
- New offline checks: `npm run smoke`, `npm run ssrf`, `npm run activate`.

## 0.3.0

- Public release preparation.
- Removed OAuth-token support and the automatic reading of other tools' token files (`~/.claude-oauth-token`, `~/.claude-nl-token`). Only an Anthropic API key (SecretStorage or `ANTHROPIC_API_KEY`) is used.
- User interface, commands, settings descriptions and messages translated to English; README is English with a Russian section.
- Extension is disabled in untrusted and virtual workspaces.
- Added marketplace metadata (publisher, repository, keywords, PNG icon) and a changelog.

## 0.2.0

- Renamed from "Claude Code Lite" to OrcaDev (new extension id, command and setting prefixes `orcaDev.*`).

## 0.1.0

- First working version: chat panel, agent loop, six tools, approvals with diff preview.
