<h1 align="center">Codex Web</h1>

<p align="center"><strong>A self-hosted workspace for the Codex CLI</strong><br>Resume a terminal conversation, review a patch, and open the running application from a browser.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@chulise/codex-web"><img alt="npm" src="https://img.shields.io/npm/v/@chulise/codex-web?style=flat-square&amp;logo=npm&amp;color=cb3837"></a>
  <a href="#installation"><img alt="Bun 1.3 or later" src="https://img.shields.io/badge/Bun-1.3%2B-f2ceab?style=flat-square&amp;logo=bun"></a>
  <a href="https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md"><img alt="Tested with Codex CLI 0.180.0" src="https://img.shields.io/badge/Codex_CLI-0.180.0-3468b5?style=flat-square"></a>
  <a href="LICENSE"><img alt="MIT license" src="https://img.shields.io/badge/license-MIT-137c70?style=flat-square"></a>
</p>

<p align="center"><a href="#installation"><strong>Quick start</strong></a> · <a href="#features">Features</a> · <a href="#contents">Contents</a> · <a href="#development">Development</a> · <a href="README.zh-CN.md">简体中文</a></p>

<table align="center" width="100%">
<tr>
<td width="33%" align="center"><a href="#working-across-sessions"><strong>Sessions</strong></a><br>One history across CLI and Web</td>
<td width="34%" align="center"><a href="#git-and-code-review"><strong>Code review</strong></a><br>Compare a turn with the working tree</td>
<td width="33%" align="center"><a href="#plugins-and-pi-compatibility"><strong>Extensions</strong></a><br>Use Codex plugins and selected Pi resources</td>
</tr>
</table>

![Codex Web with session history, a coding conversation and workspace controls](docs/screenshots/workbench.png)

## Features

Codex Web uses the [Codex App Server](https://github.com/openai/codex/blob/rust-v0.180.0/codex-rs/app-server/README.md) on your machine. The session list, conversation and inspector follow [OmO Web](https://github.com/NekoCCN/OmO-Web). Codex Web runs independently and needs no OmO installation.

- **Continue work from the terminal.** Search native history, fork a conversation, or [join a live turn](#terminal-access) to follow tool calls and answer approval requests.
- **Review a change.** Compare staged and unstaged edits, inspect the diff Codex reported for the turn, and [try an alternative in a worktree](#git-and-code-review).
- **Manage Codex.** Check [account limits](#accounts-and-models), change workspace permissions, edit numbered presets, inspect hooks and manage local plugin marketplaces.
- **Delegate a task.** Give a [subagent](#parallel-execution) an independent question, inspect its output and send follow-up instructions while the main conversation continues.
- **Bring over a Pi workflow.** Preview a template with real arguments, add a skill for one session, or [apply a Pi palette](#mobile-layout-and-appearance) to this browser.
- **Check the result on a phone.** Open a [development server preview](#development-server-previews), download an artifact or interact with a [GenUI report](#files-and-interactive-results).

## Contents

| Area | Sections |
| --- | --- |
| Getting started | [Installation](#installation) · [Local packages](#local-packages) |
| Workspace | [Sessions](#working-across-sessions) · [Terminal access](#terminal-access) · [Messages](#messages-and-commands) · [Git and review](#git-and-code-review) |
| Configuration | [Accounts and models](#accounts-and-models) · [Project instructions](#project-instructions-and-context) · [Plugins and Pi](#plugins-and-pi-compatibility) |
| Execution | [Subagents and ACP](#parallel-execution) · [Application previews](#development-server-previews) · [Files and GenUI](#files-and-interactive-results) · [Mobile](#mobile-layout-and-appearance) |
| Operations | [HTTPS](#direct-https) · [Reverse proxy](#reverse-proxy) · [Services](#service-lifecycle) · [Environment](#configuration-reference) |
| Contributors | [Source map](#development) · [HTTP and events](#http-and-events) · [Checks and packaging](#checks-and-packaging) · [Troubleshooting](#troubleshooting) |

## Installation

Install [Bun](https://bun.com/docs/installation) 1.3 or later and the [Codex CLI](https://developers.openai.com/codex/cli/). The Linux compatibility target is Bun 1.4.5 with Codex CLI 0.180.0. With Node.js 18 or later, install the launcher and run it from your project directory.

```sh
npm install -g @chulise/codex-web
codex-web
```

### From source

```sh
codex --version
git clone https://github.com/NekoCCN/Codex-Web.git
cd Codex-Web
bun install --frozen-lockfile
bun run start
```

Open [127.0.0.1:4318](http://127.0.0.1:4318). Check **Codex account** at the bottom of the sidebar, select a directory and create a session. A useful first request is “Find the test commands for this project and explain what they cover. Leave the files unchanged.” Review tool calls in the conversation.

The default workspace is the directory where the server starts. To work on another repository, substitute an existing directory below. After the initial build, `bun run serve` reuses the browser assets.

```sh
CODEX_WEB_WORKSPACES="$HOME/OpenProjects/my-project" bun run serve
```

### Local packages

Run `bun run npm:pack` in the checkout to build both distributions. The npm launcher needs Node.js 18 or later. Install the local package from a trusted build with the following Linux commands:

```sh
cd dist/npm
sha256sum -c codex-web-0.1.3.tgz.sha256 &&
  npm install --global --offline --ignore-scripts ./codex-web-0.1.3.tgz
codex-web --version
```

Run `codex-web tui` **from your project directory** and select the Web start option. Press Q to stop the foreground instance. Use `codex-web serve` to start directly with environment settings. See the [launcher guide](packaging/npm/README.md) for saved settings and removal.

For a Bun-only deployment of the workbench, copy the archive and matching checksum from `dist/` to an empty directory on a host with Codex installed. Verify and extract them there, then point the server at an existing project:

```sh
sha256sum -c codex-web-0.1.3.tar.gz.sha256 &&
  tar -xzf codex-web-0.1.3.tar.gz &&
  CODEX_WEB_WORKSPACES="$HOME/OpenProjects/my-project" bun codex-web-0.1.3/dist/server.js
```

## Working across sessions

Open session management in the sidebar to browse by project, search message text and preview a thread. Resume it to continue the work or fork it to compare approaches. The session header also offers rename, archive and terminal handoff when available.

- `/projects` creates or renames a Codex project whose only root is the current authorized directory. Join or leave it, pin the thread or move it to a section. These operations organize history without moving files.
- `/archive` opens archive options. Close the thread on all clients first. To undo an archive, select it in archived history and confirm restoration. Codex may also archive or restore descendant threads.
- `/clear` starts a fresh session. `/quit` and `/exit` close an idle session after confirmation and retain its history. Permanent `/delete` remains a terminal operation because it can recursively delete descendants.

### Terminal access

The default server starts a private `codex app-server` over standard input and output. For live collaboration on Linux, follow the [shared terminal setup](docs/codex-terminal.md). Start a Codex App Server on a private Unix socket, connect the TUI with `codex --remote`, then point the workbench at the same socket and Codex profile.

```sh
CODEX_WEB_APP_SERVER_SOCKET="$HOME/.local/run/codex-web/shared.sock" \
  CODEX_WEB_WORKSPACES="$HOME/OpenProjects/my-project" bun run serve
```

Choose a loaded thread from the live session list. The first client to answer an approval resolves it for both. Closing the Web session detaches it. Stopping a shared turn interrupts it for everyone. Account controls are read-only here. Unset the socket variable and restart to return to standalone mode.

### Messages and commands

Type `/` to browse commands, `@` to reference a file, or use the paperclip to upload an attachment. While Codex is busy, steer the current turn or queue a follow-up. After stopping a standalone turn, recover returned text into the draft before refreshing the page. Reattach images manually. Shared sessions keep the native queue.

| Command | What opens |
| --- | --- |
| `/pwd`, `/permissions`, `/profiles` | Current directory, file access, command approvals and permission profiles |
| `/goal`, `/review` | Goal controls and a review request |
| `/init`, `/recap` | Project instructions or a recap request to inspect in the draft before sending |
| `/memories` | Memory preferences and a confirmation step before reading the selected summary, which may include other projects |
| `/btw`, `/side` | A [one-off model question](docs/thread-tools.md) about the latest completed turn, kept out of the main conversation |
| `/remote`, `/rc`, `/voice` | Remote control status and available voices. These panels do not start remote access or audio capture |
| `/export`, `/raw` | Markdown download or an editable copy of user and assistant text for copying, saving or system sharing |

### Git and code review

Open `/diff` and select a file. If you staged a change and then edited the same file again, inspect both patches separately. Untracked files may contain private data. The turn diff below shows what Codex reported, even if local Git inspection is unavailable.

Use `/worktree` or `/cd` to open another directory, browse its history or continue a copy of the conversation there. The original thread keeps its directory and draft. On supported local Linux repositories you can create a detached worktree at the current commit. Uncommitted edits stay behind. Create a branch in Git before keeping new commits. Use `/add-dir` to manage additional writable directories. See [Git worktrees and workspace boundaries](docs/git-worktrees.md).

[Contents](#contents)

## Accounts and models

Open `/account` to see masked login details, plan, usage windows and credits when available. On a direct local standalone connection you can start or cancel a ChatGPT browser or device-code login, sign out and switch eligible workspaces under the current account. Finish active turns, approvals and queues before switching. The change affects terminals using the same Codex profile. Manage API keys in Codex itself.

Choose the model, reasoning effort and mode beside the composer. Inspect the current provider and default in `/providers`. Switching between eligible configured gateways changes the default for **new sessions**. Check the destination before confirming, since prompts and tool results will go there.

| Command | Scope |
| --- | --- |
| `/debug-config` | Configuration layers in precedence order |
| `/experimental` | Runtime features and supported process-wide switches that reset on restart |
| `/hooks`, `/warnings` | Hook status, recent execution results and filtered native warnings |

### Project instructions and context

Use `/prompts` for reusable workbench instructions. Choose when to include enabled instructions, such as at session start, after compaction or on ordinary turns. Use `/presets` for the separate Codex terminal slots 0–9. Inserting a preset prepares a draft. Saving or deleting a slot updates `tui.presets` in the shared user configuration.

Open the overview for context usage, cache statistics and model compaction thresholds. Available metrics depend on the provider. For an existing Claude Code or Cursor project, open `/import` at the Git root. Review source and destination files before accepting a whole category. Existing targets block that category. If an import stops midway, inspect the files before retrying.

## Plugins and Pi compatibility

Use a direct connection on the host to a standalone foreground instance for plugin management. Finish pending work before editing shared settings. See [native account, plugin and MCP controls](docs/codex-terminal.md) for detailed eligibility checks.

| Command | Workflow |
| --- | --- |
| `/skills` | Search loaded skills, add a reference to a draft or change a verified skill's configuration. Start a fresh thread to pick up changes |
| `/marketplace` | Inspect a local project marketplace and register its directory. Registration and plugin installation are separate steps |
| `/plugins`, `/apps` | Inspect sources, skills, hooks and app access. Install or remove eligible local plugins. A thread-level disable switch cannot revoke existing access |
| `/mcp` | Inspect servers and tools, reload connections, authorize supported same-origin services or preview a single eligible local text resource up to 32 KiB |

### Using Pi resources

1. Open **Extensions** or enter `/pi-plugins` or `/plugin-bridge`. The [Pi bridge](docs/plugin-bridge.md) reads installed resources from the selected Pi user profile.
2. Preview a skill or fill in a template's arguments. Append the result to your draft for a single use. Nothing is sent automatically.
3. For repeated use, select up to 24 resources, verify the names and endpoints, then start a new session in the same directory. Use the displayed names, for example `$pi-visitor` or `/pi-inspect "login form" regression`. Select resources again after reopening history.

Manual-only skills retain that policy. The bridge supports text and selected references, templates and eligible unauthenticated HTTPS or loopback HTTP MCP services. Review tool visibility before enabling a service. Credentials, launch commands and Pi JavaScript or TypeScript extensions stay with Pi. Only load trusted resources, since text can influence tool calls and MCP services can receive data.

## Parallel execution

Open `/tasks` to inspect this session’s workers, including tasks started by the model. Expand a task for its model, output and conversation. You can message or cancel a live worker. In `/agents`, choose **Run a subagent** and pick the local worker or an ACP backend directly. Roles and categories are optional.

For parallel tasks, open **Floating reader** and switch workers from the menu at the top. Each conversation has its own tool calls and results. The visible reader checks active tasks about every 750 ms and previews output when the backend streams it.

New standalone Web threads expose a [Codex dynamic tool](https://developers.openai.com/codex/app-server/) called `subagent`. Codex keeps its built-in `spawn_agent`. Choose **View Codex subagents** to inspect up to 100 direct child threads in this workspace. Each read-only view shows up to 120 entries and 64,000 characters. The model shown there is the reported thread setting.

Open a native child thread to follow its replies and running tools. Completed commands show matching terminal output. Raw MCP results and file diffs stay private.

To try it, ask the model to list available backends and delegate a small read-only task. Confirm the destination and prompt in the workbench. The Web tool accepts a `prompt` alone for local work or a `backend` for ACP. It also accepts `subagent_type` or `category`. Choose only one target. Set `run_in_background` to keep working while the child runs. The tool can list recent delegated tasks, query a backend's models, or use `task_id` to read output or cancel a run.

A local worker requires standalone Codex with a built-in read-only or workspace sandbox and human approval. The Web worker uses the current project as its only workspace root. Additional directories in the parent profile stay with the parent. Finish local tasks before changing permissions.

The workspace panel lists background terminals. The task list reflects actual `update_plan` calls. Choosing plan mode alone does not populate it.

### External ACP agents

For a trusted external agent, set `CODEX_WEB_ACP_MANIFEST` to the absolute path of a private JSON file. Replace the sample command and arguments with the agent's actual ACP invocation.

```json
{ "version": 1, "roles": { "external-demo": { "command": "/absolute/path/to/agent", "args": ["--acp"] } } }
```

Select the backend, role and model before dispatch. An ACP program runs on the host with its own permissions and approval rules. Subtasks can incur separate model charges.

If you already use Extra, select `~/.omo/acp-manifest.json` under **Codex runtime → Choose ACP manifest** in the launcher. For `serve`, pass the path explicitly.

```sh
CODEX_WEB_ACP_MANIFEST="$HOME/.omo/acp-manifest.json" codex-web serve
```

Open **Extensions → ACP backends** with `/extensions` to check models and sign-in status. Use `/agents` to edit **Roles and categories** or **Run a subagent**. This workbench saves overrides separately and leaves the Extra manifest untouched. Each backend uses its own login. Verification and dispatch may consume quota.

For each role or category, choose **Follow backend default** to read the current model on each run, or select a fixed model from the live list. You can save a Thinking level separately. If a future model rejects it, the task stops before sending the prompt. A one-time model selection leaves the saved binding unchanged.

## Development server previews

With password protection enabled, ask Codex to share a running page such as `http://127.0.0.1:5173/settings` through `send_link`. The workstation makes the connection, so a phone can open the page through the authenticated workbench while the development server stays on loopback.

### Origin grants and expiration

A preview grants access to the **entire origin**, including writes. By default the host can reach private services as well as public sites. To limit previews, set a comma-separated list of loopback or private IPv4 HTTP origins before startup:

```sh
export CODEX_WEB_LINK_ORIGINS='http://127.0.0.1:5173,http://192.168.1.20:8080'
```

Links last 30 minutes. First access and explicit renewal restart that interval up to eight hours from creation. Revoke a link or restart the workbench to remove access without stopping the upstream server.

## Files and interactive results

Uploaded files go under `.omo_web/attach_file/` inside the workspace. Exclude that directory from Git if inputs are private. Ask Codex to return a generated report with `send_file`. A thread created in another client may lack the Web tools. Start a new standalone Web session if needed.

### GenUI

Ask for a `render_genui` result to explore measurements, review a diagram or complete a form in the conversation. See the example payloads for [interactive forms](docs/genui-examples.json), [relationships](docs/genui-relations.json), [diagrams](docs/genui-diagrams.json) and [practice exercises](docs/genui-practice.json).

## Mobile layout and appearance

Open `/theme` for light and dark appearance, language and motion preferences. Use `/pi-plugins` to preview a [Pi theme](docs/pi-palettes.md) and apply its converted palette to this browser. Use `/keybindings` for shortcuts and [`/title` or `/statusline`](docs/status-display.md) to choose visible fields. Project and session names stay out of the tab title by default.

<p align="center">
  <img src="docs/screenshots/mobile.png" width="320" alt="Codex account on a phone in dark mode">
  <img src="docs/screenshots/git-diff.png" width="320" alt="Staged and unstaged changes for one file on a phone">
</p>

The screenshots use an isolated profile, the real Codex CLI and simulated model responses on loopback.

[Contents](#contents)

## Deployment

The default listener is loopback only. Anyone with access can read conversations and operate local tools. Set a password and use HTTPS before connecting remotely. The browser password is independent of the Codex account.

### Direct HTTPS

In the installed launcher, select the network interface, configure a password and generate a certificate with OpenSSL 1.1.1 or later. To supply an existing certificate instead, replace the example interface address, hostname and paths below. The certificate must cover the hostname and the origin must match the fixed port.

```sh
codex-web password-file "$HOME/.codex-web-password"
export CODEX_WEB_PASSWORD_FILE="$HOME/.codex-web-password"
export CODEX_WEB_HOST=192.168.1.20
export CODEX_WEB_PORT=4318
export CODEX_WEB_ORIGIN=https://web.example.com:4318
export CODEX_WEB_TLS_CERT="$HOME/certs/fullchain.pem"
export CODEX_WEB_TLS_KEY="$HOME/certs/privkey.pem"
codex-web serve
```

### Reverse proxy

For TLS termination on the same machine, start in a fresh shell with a private password file and the external HTTPS origin. Preserve the incoming `Host` header and stream server-sent events without buffering.

```sh
CODEX_WEB_PASSWORD_FILE="$HOME/.codex-web-password" \
  CODEX_WEB_PROXY_ORIGIN=https://web.example.com codex-web serve
```

### Service lifecycle

Save launcher settings and stop the foreground instance before registering a user service. Linux uses user systemd and Windows uses Task Scheduler. The service rereads saved settings at startup.

```sh
codex-web service register
codex-web service status
```

Use `start`, `stop` or `restart` as needed. Run `codex-web service unregister` before `npm uninstall --global @chulise/codex-web`. User data remains in place.

### Configuration reference

| Variable | Purpose |
| --- | --- |
| `CODEX_WEB_BIN` | Codex executable or JavaScript entry. Defaults to `codex` on PATH |
| `CODEX_WEB_DATA` | Workbench state, default `~/.codex-web` |
| `CODEX_WEB_CLI_AGENT_DIR` | Native profile, falling back to `CODEX_HOME` and then `~/.codex` |
| `CODEX_WEB_WORKSPACES` | Existing directories separated by `:` on Linux/macOS or `;` on Windows |
| `CODEX_WEB_APP_SERVER_SOCKET` | Absolute path to a shared private Unix socket, without a scheme |
| `CODEX_WEB_ACP_MANIFEST` | Trusted external agent definitions |
| `CODEX_WEB_LANG` | Launcher and service language, `en` or `zh-CN` |
| `CODEX_WEB_HOST`, `CODEX_WEB_PORT` | Default `127.0.0.1:4318`. Port 0 selects a free HTTP port |
| `CODEX_WEB_PASSWORD_FILE` | Private browser password file |
| `CODEX_WEB_ORIGIN`, `CODEX_WEB_TLS_CERT`, `CODEX_WEB_TLS_KEY` | Direct HTTPS origin and PEM files |
| `CODEX_WEB_PROXY_ORIGIN` | External HTTPS origin without a path or trailing slash |
| `CODEX_WEB_LINK_ORIGINS` | Optional preview allowlist |

## Development

### Source map

| Location | Responsibility |
| --- | --- |
| [src/main.ts](src/main.ts) and [src/server.ts](src/server.ts) | Startup, workspace access, HTTP routes and event delivery |
| [src/provider/](src/provider/) | Codex App Server transport, threads, account and native controls |
| [src/web/](src/web/) and [public/](public/) | Browser client, layout and [design conventions](DESIGN.md) |
| [src/plugin-bridge.ts](src/plugin-bridge.ts) | Pi resource review and session setup |
| [native/](native/) | File delivery and GenUI validation |
| [packaging/npm/](packaging/npm/) | Launcher, password setup and user services |

### HTTP and events

The browser reads `/api/bootstrap`, lists sessions at `/api/sessions` and receives updates over the `/api/events` server-sent event stream. The server connects to Codex over standard I/O or the configured private socket. Keep that socket private even behind an authenticated proxy.

### Checks and packaging

```sh
bun run check
bun run verify:native
bun run test
bun run npm:pack
(cd dist && sha256sum -c *.sha256)
(cd dist/npm && sha256sum -c *.sha256)
```

The native checks cover the provider, HTTP and browser integration. The full suite rebuilds the client. Browser, platform, installed-package and TLS tests have [additional requirements](docs/VERIFY.md). Real CLI integration tests use temporary projects and a local model endpoint. Packaging creates local files without publishing them.

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Browser assets are missing or stale | Run `bun run build` in the checkout and reload. For a packaged build, verify and extract the whole archive |
| A terminal thread is missing | Verify the shared socket, profile, workspace and loaded thread. A standalone terminal has no live connection to join |
| Plugin or account controls are unavailable | Open the foreground standalone server directly on the host. Finish pending turns, approvals and queues |
| No preview card appears | Check password protection, the origin allowlist and whether this thread was created with Web tools |
| A setting appears unchanged | Inspect `/debug-config` for precedence, refresh native state and try a new session before repeating a write |

Use `/feedback` or `/debug` on a local foreground instance to create a diagnostic ZIP of up to 12 MiB. Nothing uploads automatically. Optional logs may include other conversations, paths and tool results. Inspect the archive before sharing it.

Based on OmO Web. Distributed under the [MIT license](LICENSE) with the original attribution retained.
