# DevNow

DevNow is a modified build of **CloudCLI UI** based on upstream version `1.37.11` (`@cloudcli-ai/cloudcli`). The systemd override selects the local server build and keeps the existing database, provider sign-ins, projects, and configured plugins. The chat panel is built from the matching upstream frontend source. [CloudCLI UI](https://github.com/siteboon/claudecodeui)

The source includes server replacements, the chat composer patch, the Ponytail controls plugin, and build and test scripts. The usage and background-task panels can read from the separately installed Codex Usage, Claude Usage, and Agent Monitor plugins. See the [implementation notes](docs/implementation.md) and [upstream license and notices](LICENSE).

## Use

- Use **Open/Create Project** with the folder icon. Enter or browse to a directory and leave the clone URL blank to open it or create it if missing. An existing project keeps its name and sessions.
- Select **GPT-6.2 Sol** in a Codex chat. The catalog comes from the installed Codex CLI and refreshes after 60 seconds. A CLI catalog lists known models. A successful turn confirms access with the configured account.
- The chat composer highlights the current Ponytail mode. Choose a mode to switch it, or open the **Ponytail** tab to set the host default and interactive Claude Code band preference.
- Open **Codex Usage** or **Claude Usage** for quota windows. **Agent Monitor** tracks Claude Code processes, background agents, and shells.
- **Shell** runs the interactive native CLIs. CloudCLI's regular chat uses the Claude Agent SDK or Codex SDK. Use Shell when you need Codex's native approval prompts or interactive commands.
- Claude approvals remain pending until answered or cancelled. To set an expiry in milliseconds, set `CLAUDE_TOOL_APPROVAL_TIMEOUT_MS` in the service environment.
- Use **Quick Settings → Theme** to select Light, Dark, or System. Select a provider and open the project model defaults in Quick Settings to choose the model and reasoning for new chats. Clearing the project selection restores the global preference.
- **Files** loads one directory at a time and fetches a folder's contents when you open it. The built-in editor highlights recognized source and configuration files, including PHP, Rust, YAML, Dockerfiles, and Nginx configs. Markdown files open with a live preview. Press Enter to continue a list item, indent to nest it, and use triple backticks for fenced code.
- Set `DEVNOW_CODEX_STEERING=1` in the service environment to enable **Steer current response** for Codex. It uses the running turn's native App Server connection. Start a new turn after enabling the setting.

## Build and rollback

The maintained source replacements are in `patches/`. The server build expects `@cloudcli-ai/cloudcli@1.37.11` installed at `/usr/lib/node_modules/@cloudcli-ai/cloudcli`. From the DevNow development checkout, run:

```bash
node build.mjs
```

For a fresh service installation, run these commands from the selected release's installation directory under the service user's home. Stop the service before rebuilding its active runtime.

```bash
node build.mjs
node install-ponytail.mjs
./apply-service.sh
```

Run the plugin installer for new installs and upgrades. It preserves existing plugin settings. The service script targets an existing Linux `cloudcli` systemd service with its health endpoint on `127.0.0.1:3001` and runtime metadata under `/root/.cloudcli/`. Use Settings → Plugins to disable Ponytail Controls separately. To roll back the server, remove `/etc/systemd/system/cloudcli.service.d/95-local-native.conf`, run `systemctl daemon-reload`, and restart `cloudcli` when agent sessions are idle.

After building the server, run `node --test tests/chat-usage.test.mjs tests/chat-panel-tasks.test.mjs tests/workspace-file-tree.test.mjs` for the chat and file tree tests. The smoke test (`node tests/smoke.mjs`) starts disposable servers, accounts, and terminals and requires permission to bind loopback ports and launch Chromium.

On the original host, develop in `/var/www/cloudcli`. The live service uses `/root/cloudcli-native`, which links to its installation under the service user's home. [Host layout](docs/implementation.md#development-checkout-and-live-installation)

For a trusted, single-user host, `WORKSPACES_ROOT=/` with `DEVNOW_ALLOW_SYSTEM_WORKSPACES=1` lets the authenticated project picker browse and create directories wherever the CloudCLI service account has access. [Host filesystem access](docs/implementation.md#host-filesystem-access)

## Chat composer controls

The panel above the message field contains Ponytail, quota bars for the selected Claude or Codex provider, and a button for the current session’s subagents and background tasks. Claude quota loads when you select **Show usage**. **Load older tasks** retrieves earlier history on demand. Ponytail actions send a separate chat turn and preserve an existing draft and its attachments. The terminal still supplies the native inline band and its host-only metrics.

Build the frontend from upstream tag `v1.37.11` at commit `de4c768b04a162aa81667086e5599cab5713699a`. Run the following commands from a disposable upstream checkout because the build script patches its frontend sources. Set `DEVNOW_DIR` to the absolute path to your DevNow checkout.

```bash
"$DEVNOW_DIR/build-chat-frontend.sh" "$PWD"
node "$DEVNOW_DIR/tests/chat-panel-browser.mjs" "$PWD/dist"
node "$DEVNOW_DIR/install-chat-frontend.mjs" "$PWD/dist"
```

The browser test uses a disposable server, mocked quota responses, and WebSocket interception. The last command activates the frontend in the checkout named by `DEVNOW_DIR`. To deploy a verified build to the live service, run `install-chat-frontend.mjs` from the home installation directory with the verified build as its argument. Activation switches that runtime’s frontend symlink atomically and keeps older hashed assets available for open tabs. To roll back only the composer frontend, point that runtime’s `dist` link at the upstream npm package’s `dist` directory again.

## Project code editor

**Files → Open Code Editor** opens the selected project in code-server in a full browser tab. Set up code-server with access to the same absolute project paths. Bind it to loopback and use an authenticated HTTPS endpoint that forwards WebSockets. Set `VITE_DEVNOW_CODE_SERVER_URL` to that browser-facing URL when building the DevNow frontend. The built-in editor is always available from the file tree. [code-server installation and exposure](https://coder.com/docs/code-server/guide)

Install project language tools from code-server's Extensions view. JavaScript, TypeScript, and CSS language tools are built in. Use Open VSX extensions such as Intelephense for PHP, rust-analyzer for Rust, BasedPyright for Python, YAML for `compose.yaml`, Docker for Dockerfiles, and Nifty Nginx for Nginx configs. Workspace-aware completions depend on the language server and the project's installed tooling. [Extensions in code-server](https://coder.com/docs/code-server/FAQ), [Open VSX Registry](https://open-vsx.org/), [Nifty Nginx](https://getnifty.dev/nginx/)

## Development and releases

Make changes on `dev`. Update the relevant documentation in the same change. Keep this README current for setup and usage, and update `docs/` when implementation details, dependencies, or verification steps change.

Merge `dev` into `main` to release. GitHub Actions tags each release, advances its major branch (for example, `1.x`), and publishes the source archives. DevNow starts at `v1.0.0`. Conventional commit messages determine subsequent versions. Breaking changes bump the major version, `feat` bumps the minor version, and other changes bump the patch version.
