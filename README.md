# DevNow

DevNow is an independently released fork of CloudCLI UI. Its build baseline is pinned to upstream version `1.37.11`. DevNow checks its own GitHub releases and administrators install those releases manually. The local server keeps existing databases, provider sign-ins, projects, and plugins. [DevNow releases](https://github.com/alijvhr/DevNow/releases)

The source includes server replacements, the chat composer patch, the Ponytail controls plugin, and build and test scripts. The usage and background-task panels can read from the separately installed Codex Usage, Claude Usage, and Agent Monitor plugins. See the [implementation notes](docs/implementation.md) and [upstream license and notices](LICENSE).

## Use

- Use **Open/Create Project** with the folder icon. Enter or browse to a directory and leave the clone URL blank to open it or create it if missing. An existing project keeps its name and sessions.
- In **Projects**, drag a project by its grip, or focus the grip and press the up or down arrow. DevNow saves the manual order to your account. Choose alphabetical or recent activity in **Settings → Appearance → Project sorting** to switch back.
- Open **Files** to browse the workspace, including hidden, untracked, and Git-ignored entries. Dependency and version-control metadata directories such as `node_modules` and `.git` are omitted.
- Open the model picker in a Codex chat to select GPT-6.3 Astra, GPT-6.2 Astra, GPT-6.2 Sol, or other models available to your Codex account. DevNow reads the installed Codex CLI's refreshed catalog and caches it for 60 seconds. If it cannot read a refreshed catalog, it uses the CLI's bundled catalog when available. A successful turn confirms access with the configured account.
- The Claude model picker lists the models the installed Claude Code offers your account, including releases newer than DevNow, plus the `best`, `opusplan`, and 1M-context aliases. DevNow asks Claude Code for the list without starting a session and refreshes it in the background after 60 seconds. If Claude Code cannot answer, the picker uses DevNow's built-in list. The chat reloads both providers' lists when its tab regains focus.
- The message editor follows the workspace theme and formats Markdown headings, lists, and code as you type. It shows the formatting markers on the line you are editing, and on a whole code block while the cursor is inside it, and hides them elsewhere. Press Enter within a list to continue it, or Ctrl+Enter (Cmd+Enter on macOS) to send.
- Unsent text in a session's composer, or in a new chat's composer, is saved for that chat and survives a page refresh or a service restart. A new chat also keeps its model and reasoning picks until you send it, and a session keeps its own model, reasoning, and permission mode.
- A chat opened by session URL waits for that session to resolve before it accepts a send. Its draft stays associated with that session.
- Opening a chat scrolls to the end of its transcript. Scrolling up, even slightly, stops following new output until you scroll back to the bottom. After you send a prompt, it moves to the top of the view while the reply streams. Scrolling while a reply streams leaves the view where you put it. Scroll down to the end to follow new output. The current turn’s prompt pins to the top and slides out of view as you scroll toward the end. It slides back when you scroll toward older messages. Scroll into an earlier or later turn to see its prompt, or use **Jump to latest prompt** to return to the newest turn. Long prompts show up to seven lines; select **Show more** at the bottom of the prompt to read the rest. Click a pinned prompt to scroll to the start of its turn.
- The chat composer highlights the current Ponytail mode. Choose a mode to switch it, or open **Ponytail** from **Chat information** to set the host default and interactive Claude Code band preference.
- Open **Chat information** for **Codex Usage**, **Claude Usage**, **Agent Monitor**, **Scheduled Prompt**, **Ponytail**, **Sessions**, and **Task Queue**. Agent Monitor tracks Claude Code processes, background agents, and shells.
- **Shell** runs the interactive native CLIs. Use Shell for Codex's native approval prompts or interactive CLI commands.
- A detached Shell stays available while it produces output and expires after 30 minutes with neither a client nor output.
- Claude approvals remain pending until answered or cancelled. To set an expiry in milliseconds, set `CLAUDE_TOOL_APPROVAL_TIMEOUT_MS` in the service environment.
- Use **Settings → Appearance → Theme** to select Light, Dark, or System, and **Color theme** to select Default, Nord, Dracula, Solarized, Rosé, High contrast, or Glass. Each color theme has light and dark variants and also colors the code editor and the Shell terminal. The browser remembers the color theme.
- The workspace tabs (Chat, Shell, Files, Source Control) share the title row, with labels on wider screens. **New Session** for the selected project and project search stay at the top of the sidebar. Drag the sidebar's edge, or focus it and press the arrow keys, to resize it between 220 and 480 pixels. Double-click the edge to reset it. The browser remembers the width.
- Open **Settings → Agents → Claude or Codex → Plugins** to search installed plugins and plugins from configured marketplaces. Install, enable, or disable user-profile plugins and start a new session to load changes. Claude project and local installations are listed with their scope. Add marketplaces through the provider CLI.
- **Files** loads one directory at a time and fetches a folder's contents when you open it. The built-in editor highlights recognized source and configuration files, including PHP, Rust, YAML, Dockerfiles, and Nginx configs. Markdown files open with a live preview. Press Enter to continue a list item, indent to nest it, and use triple backticks for fenced code.
- Answer Codex questions above the composer using the offered choices or a typed reply. Unanswered asynchronous questions stay available when Codex finishes its turn or you reload the chat. To send a follow-up to a running Codex response, type it and choose **Steer current response** in the send menu. Set `DEVNOW_CODEX_STEERING=0` in the service environment to use the legacy SDK.
- For Codex, the composer's token count is input plus output, excluding cache reads. Codex counts the cached context as input again on every tool call, so with cache reads included a long task reaches tens of millions of tokens. The detailed report lists cache reads separately.
- Click the session ID beside the project name to copy it. Codex shows the DevNow session ID while it waits for the Codex thread ID. Once the thread ID appears, use it to reference the Codex transcript from another chat.

## Build and rollback

The maintained source replacements are in `patches/`. The server build uses `@cloudcli-ai/cloudcli@1.37.11` at `/usr/lib/node_modules/@cloudcli-ai/cloudcli` as an input and copies into the DevNow runtime only the dependencies its server code imports, about 140 MB. Upstream also lists its frontend packages, and the served frontend is prebuilt. The runtime omits the Claude Agent SDK's bundled Claude Code binary, because DevNow always starts the `claude` on `PATH` outside Windows. It also omits the bundled Codex binary when the build host has `codex` on `PATH`; DevNow then uses that CLI. Set `DEVNOW_UPSTREAM_DIR` to use a separate unpacked copy of that pinned package with its dependencies installed. Both builds read the DevNow version from the checkout's tag history. For a source archive without Git metadata, set `DEVNOW_VERSION` to the archive's release version for both builds. From the DevNow checkout, run:

```bash
node build.mjs
./devnow version
```

Build and verify the server and frontend from the same DevNow revision before activating the release. For the service installation, run these commands from the selected release's installation directory under the service user's home after agent sessions are idle:

```bash
node build.mjs
node install-ponytail.mjs
node install-chat-frontend.mjs /path/to/verified/dist
./apply-service.sh
```

Run the plugin installer for new installs and upgrades. It preserves existing plugin settings. The service script checks that `devnow.service` starts this installation's runtime, restarts it when agent sessions are idle, and waits for the health check. The health port and existing runtime metadata under `/root/.cloudcli/` support host compatibility. To roll back, select the previous verified DevNow server and frontend together and activate them when agent sessions are idle.

After building the server, run `node --test tests/chat-usage.test.mjs tests/token-usage.test.mjs tests/chat-panel-tasks.test.mjs tests/workspace-file-tree.test.mjs` for the chat and file tree tests. Run `node --test tests/codex-models.test.mjs tests/claude-models.test.mjs` to verify model discovery and its offline fallbacks. Run `node --test tests/install-chat-frontend.test.mjs` to verify frontend activation and release pruning. The smoke test (`node tests/smoke.mjs`) starts disposable servers, accounts, and terminals and requires permission to bind loopback ports and launch Chromium.

On the original host, develop in `/var/www/devnow`. The live `devnow.service` runs the installation under the service user's home. [Host layout](docs/implementation.md#development-checkout-and-live-installation)

For a trusted, single-user host, `WORKSPACES_ROOT=/` with `DEVNOW_ALLOW_SYSTEM_WORKSPACES=1` lets the authenticated project picker browse and create directories wherever the DevNow service account has access. [Host filesystem access](docs/implementation.md#host-filesystem-access)

## Chat composer controls

The bar above the composer shows subscription usage, Ponytail controls when installed, and **Agent tasks**. On phones, **Usage** and **Ponytail** open their controls on demand, and **Tasks** shows the running count. The Ponytail button shows the current mode when available. Session token usage is in the composer toolbar. Click it for a detailed report: input, output, cache, turns and requests, the startup context (system prompt, tools, memory files such as CLAUDE.md and AGENTS.md, skills and plugins), and a per-turn table. Claude figures come from the SDK; Codex context is estimated. Running background tasks and transcript export appear above the transcript. The **Chat information** button sits beside the schedule button. It opens installed dashboards and plugin views, such as usage, monitoring, statistics, token cost, Scheduled Prompt, Ponytail, Sessions, and Task Queue. Select the **Chat** tab to return from a dashboard.

To send a message later, type it in the composer and use the clock button to choose a delay or a date and time. Scheduling the first message opens its new chat. A chat moves to the top of **Conversations** when you schedule a message and again when the server sends it. Use the pencil button beside the X above the composer to edit the pending message's text or send time. Use the X to cancel it.

Subscription usage loads automatically while the chat is visible and refreshes once a minute. Each quota window shows the time remaining and the reset weekday and time in your browser’s time zone.

**Agent tasks** counts running subagents and confirmed background jobs for the current chat, including Codex agents shown above the transcript after their parent turn ends. The popup shows short titles and elapsed time when the task has a recorded start. Open **History** for past tasks and **Load older tasks** for earlier entries. Select a subagent to view its transcript. Ordinary tool calls appear in the chat transcript.

Claude can post a follow-up after the initial response when background work finishes. Queued messages wait for that follow-up. If Claude exits or stops waiting before reporting back, the chat shows the reason. To talk to Claude while its background work runs, choose **Steer** in the send menu: the message starts a turn on the same process and the work keeps running.

Choose a Ponytail action while the chat is idle, even if you have already typed a draft in a new chat. The action sends a separate turn and keeps the draft and attachments in the composer. The terminal supplies the native inline band and its host metrics.

On desktop, Enter sends by default, and Shift+Enter adds a line or continues a list. Tab inserts a tab character. For inline code, type a backtick to insert a pair or wrap the selected text. To start a fenced code block, type three backticks and an optional language such as `js`, then press Shift+Enter. Press Down Arrow at the end of the block to move below it and add a closing fence if needed. Click a fence line to edit its Markdown source.

Use Ctrl+B for bold, Ctrl+I for italics, Ctrl+Shift+X for strikethrough, or Ctrl+E for inline code. On macOS, use Command in place of Ctrl.

Every code block and quote block in prompts and replies has its own copy button, which copies only that block. It appears on hover, or always on touch screens.

An open tab or installed app checks for a newly deployed frontend when it becomes visible, comes back online, and every five minutes. Select **Reload** to switch to the new frontend while the server continues running.

Build the frontend from upstream tag `v1.37.11` at commit `de4c768b04a162aa81667086e5599cab5713699a`. Run the following commands from a disposable upstream checkout because the build script patches its frontend sources. Keep the checkout and its output on disk, not tmpfs: `node_modules` takes about 1.7 GB and the build peaks near 1.9 GB of memory, so the script refuses tmpfs paths. A checkout that failed partway through patching cannot be rebuilt; start from a new clone. Set `DEVNOW_DIR` to the absolute path to your DevNow checkout.

```bash
"$DEVNOW_DIR/build-chat-frontend.sh" "$PWD"
npx vitest run
node "$DEVNOW_DIR/tests/chat-panel-browser.mjs" "$PWD/dist"
node "$DEVNOW_DIR/install-chat-frontend.mjs" "$PWD/dist"
```

`npx vitest run` runs the upstream client tests, which `chat-panel/upstream-tests.patch` updates for DevNow’s behavior. The browser test uses a disposable server, mocked quota responses, and WebSocket interception. The last command activates the frontend in the checkout named by `DEVNOW_DIR`. To deploy a verified build to the live service, run `install-chat-frontend.mjs` from the home installation directory with the verified build as its argument. Activation switches that runtime’s frontend symlink atomically and keeps the previous build's hashed assets available for open tabs. It deletes releases older than the previous one. For a frontend-only rollback, use a previous verified DevNow frontend that matches the running server.

## Project files

The **Files** tab lists the project root and loads each folder’s direct children when you expand it. Select a file there to open the built-in editor. Deploy the server and frontend from the same DevNow revision so the server handles these directory requests.

## Development and releases

Make changes on `dev`. Update the relevant documentation in the same change. Keep this README current for setup and usage, and update `docs/` when implementation details, dependencies, or verification steps change.

Merge `dev` into `main` to release. GitHub Actions tags each release, advances its major branch (for example, `1.x`), and publishes the source archives. DevNow starts at `v1.0.0`. Conventional commit messages determine subsequent versions. Breaking changes bump the major version, `feat` bumps the minor version, and other changes bump the patch version.
