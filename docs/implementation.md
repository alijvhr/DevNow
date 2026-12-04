# DevNow implementation and verification (CODEX)

DevNow maintains the source for a local build of CloudCLI 1.37.11. On the original host, the systemd override changed the executable path and reused the existing account database, provider homes, plugin directory, static assets, and loopback port. The service health endpoint returned OK, and the local server marker confirmed that the running process loaded the new build.

## Execution paths

| Surface | Observed runtime |
| --- | --- |
| CloudCLI chat for Claude | Claude Agent SDK, with CloudCLI selecting the local Claude executable and loading the user, project, and local settings sources |
| CloudCLI chat for Codex | OpenAI Codex SDK launching the installed native Codex executable as `codex exec` for chat turns. Existing App Server helpers handle operations such as forks and side questions |
| CloudCLI Shell | Claude and Codex in real interactive pseudo-terminals over an authenticated WebSocket |
| TwiCC | The locally cached source drives Codex App Server RPCs directly and keeps a Claude SDK client connected across prompts |
| Happier | Its source documentation describes a default Codex App Server runtime and ACP/MCP compatibility paths |
| Official CLIs and VS Code | The installed native CLI versions and VS Code packages were identified. Provider documentation describes App Server as the Codex embedding transport. The official VS Code extensions were inspected locally by version and did not run in these benchmarks |

Sources: [CloudCLI](https://github.com/siteboon/claudecodeui), [TwiCC](https://github.com/twidi/twicc), [Happier's Codex feature matrix](https://github.com/happier-dev/happier/blob/dev/docs/codex-feature-matrix.md), [OpenAI's Codex integration guide](https://developers.openai.com/blog/codex-as-a-platform), and [Ponytail](https://github.com/DietrichGebert/ponytail).

## Reported issues

| # | Finding and change | Verification and limits |
| --- | --- | --- |
| 1 | Codex marked clean EOF successful even without `turn.completed`. The patched SDK runtime emits a failed completion in that case. Claude's ordinary approval timeout was 55 seconds and coerced configured zero to 55 seconds. It now defaults to waiting for an answer or cancellation, and positive administrator-configured timeouts still work. | The missing-event regression and normal completion passed. A real GPT-6.2 Sol turn completed through the patched runtime. The Shell test reproduced a reconnect collision and passed against the new key. Historical mid-turn incidents and long-running Claude background workloads were not replayed. |
| 2 | Ponytail 5.3.2's native band is a Claude interactive terminal feature. The new Ponytail tab changes the real default mode for new sessions and the native band-visibility preference. The terminal supplies live per-session modes, Review, and Audit. | Chromium loaded the registered plugin module from CloudCLI, clicked both controls through the authenticated RPC proxy, and verified that native files changed while existing config keys were preserved. Unauthorized and invalid writes were rejected by the tested application routes. The native band itself was not exercised in this environment. |
| 3 | The reports concern end-to-end generation. CloudCLI and the native CLI ultimately run the same Codex executable over different entry points. | An unmatched pair showed a large difference, but a matched pair did not reproduce that ordering. A stable cause, throughput estimate, and speedup remain unverified. |
| 4 | The existing Codex and Claude Usage plugins are enabled. Codex Usage reads actual `account/rateLimits/read` data, including reset times. | The configured Codex account returned 300- and 10,080-minute windows with both reset timestamps. The Codex plugin HTTP tests passed. Live Claude verification requires approval to send its existing OAuth credential to Anthropic's usage/profile endpoints. |
| 5 | The existing Agent Monitor plugin is enabled and covers Claude background subagents and shell jobs. CloudCLI's Codex SDK lacks the structured App Server collaboration stream needed for an equivalent monitor. | The monitor collector passed six tests. A Codex monitor and provider-neutral task UI remain open. |
| 6 | Claude's native mode is already passed to the SDK where explicitly selected. The Codex SDK chat transport cannot handle interactive approval requests. Terminal sessions previously reused keys across providers and commands with equal prefixes, and an old socket could still send input after another attached. | The Shell key now includes the authenticated user, project, provider, session ID, and exact plain-shell command. Chromium's smoke test verified reconnect and command isolation. Native approvals remain available in Shell. Main Codex chat approval parity and Claude classifier parity remain open. |
| 7 | CloudCLI shipped a curated list without GPT-6.2 Sol, even though the selected local Codex 0.172.0 catalog includes it. | The authenticated model request reproduced the omission in stock CloudCLI and passed in the patch. A real patched turn using GPT-6.2 Sol completed with exit code 0. Discovery uses the active executable's bundled catalog with a 60-second cache and the curated catalog as fallback. Account-only remote entries outside that catalog may require a custom model or a newer CLI. |

## Timings

A paired browser/API smoke sample started stock CloudCLI in 2.09 s and the patched build in 3.63 s. The first authenticated model request took 14 ms and 111 ms, respectively. The first patched request includes executable resolution and catalog loading. Startup timings varied materially between subsequent runs.

| Probe | First agent message | Terminal result |
| --- | ---: | --- |
| Native Codex, existing configuration, ephemeral read-only probe | 8.49 s | Completed in 9.73 s |
| Patched CloudCLI Codex runtime, disposable configuration, workspace-write | 41.90 s | Completed in 52.28 s |
| Matched direct Codex exec, disposable configuration, workspace-write | — | Timed out at 65 s |
| Matched SDK invocation, same executable, directory, prompt, model, effort, and permissions | 19.89 s | Completed in 21.14 s |

Each probe ran once. Provider and host load were uncontrolled. These results do not establish comparative throughput or a fivefold SDK overhead. No performance improvement is claimed.

## Security and configuration

The Shell attachment is keyed by authenticated user, with input accepted only from the attached socket. The Ponytail backend binds to loopback and requires a separate proxy credential before serving settings. The plugin accepts a fixed set of modes and visibility values and writes only the native preferences it owns. Native SDK/CLI sandbox policies continue to apply. The stock Agent API still has historical bypass modes and defaults for certain callers. A deployment-wide permission audit and permission policy migration were outside the applied changes.

The new service override is `/etc/systemd/system/cloudcli.service.d/95-local-native.conf`. The optional `CLAUDE_TOOL_APPROVAL_TIMEOUT_MS` accepts zero or a positive number of milliseconds. The Ponytail control uses the standard Linux preference paths of this installation. The graphical settings do not supersede a Ponytail environment override.

## Development checkout and live installation

| Path on the original host | Purpose |
| --- | --- |
| `/var/www/cloudcli` | Development checkout with Git history and the `dev`, `main`, and `1.x` branches. Development builds and tests use its own `runtime/` and `frontend-releases/`. |
| `/root/.local/share/devnow` | Installed CloudCLI snapshot with the live runtime and served frontend releases. |
| `/root/cloudcli-native` | Compatibility symlink to the home installation. The systemd override starts CloudCLI through this path. |

Build and test changes in the development checkout. Deploy a selected release from the home installation directory. Verify the service with `curl -fsS http://127.0.0.1:3001/health` and resolve `/root/cloudcli-native/runtime/dist/index.html` to confirm the frontend is served from the home installation.

## Host filesystem access

CloudCLI normally limits the project picker to `WORKSPACES_ROOT` and excludes system directories. On the trusted single-user host, the `99-devnow-workspaces.conf` systemd drop-in sets `WORKSPACES_ROOT=/` and `DEVNOW_ALLOW_SYSTEM_WORKSPACES=1`. The authenticated folder browser and project endpoints use the service account's filesystem permissions. The reverse proxy and CloudCLI sign-in still protect the endpoints. Agent tool approvals are configured separately.

The project wizard opts into opening existing directories through `POST /api/projects/create-project`. It reuses the existing project ID, registers an unlisted directory without changing its files, or creates a missing directory. A path that points to a file returns an error, and the clone flow continues to use its separate endpoint.

## Workspace and chat controls

The Files view requests the project root with `directory=.` and fetches only direct children for expanded folders. The API validates each requested directory against its project root. Recursive file lookup remains available to callers such as workspace-wide search. The Markdown editor renders the same draft in its live preview without remounting the editable source when the preview is toggled.

The project code editor link passes the selected project's absolute path to the configured code-server instance as the `folder` parameter. The instance provides the extension host and language servers. Its own authentication and filesystem permissions govern workspace access.

The built-in editor keeps its existing language support and loads additional CodeMirror parsers by filename when needed. The pinned language catalogue comes from `chat-panel/editor-dependencies.patch`.

CloudCLI's systemd service uses `OOMPolicy=continue` so a child process killed under memory pressure does not cause systemd to terminate unrelated sessions. Run production frontend builds outside the live service's control group and use a disk-backed checkout.

Claude and Codex report a failed completion if the provider interrupts a turn or the event stream ends before the terminal event. Claude also reports error results carried in success-shaped SDK messages. Explicit user cancellation follows the existing abort path. With `DEVNOW_CODEX_STEERING=1`, the Codex runtime keeps an App Server connection open and sends `turn/steer` with the active turn ID. It uses the SDK transport when the setting is omitted.

The composer reads Ponytail mode through the authenticated plugin proxy and highlights the reported value. It refreshes after chat state changes and every four seconds while visible. Ponytail 5.3.3 stores Claude mode per project and Codex mode per plugin installation, so the display follows that scope. New chats display the configured native default until a session exists.

Chromium exercises project creation, native Ponytail status changes, the theme preference, project model and effort saves, keyboard folder expansion, and the code-editor link at phone width. Server tests cover project confinement and a directory with 10,001 direct entries. Frontend tests cover live Markdown and project model fallback.

## Changed components and acceptance

- `patches/codex-models.provider.ts` discovers and caches native catalog entries and reasoning levels.
- `patches/codex-runtime.provider.ts` verifies the terminal event before declaring success.
- `patches/claude-runtime.provider.ts` applies the corrected approval-timeout policy.
- `patches/shell-websocket.service.ts` and `patches/websocket-server.service.ts` isolate terminal attachments.
- `ponytail/` and `install-ponytail.mjs` provide and install the authenticated preferences tab.
- `build.mjs` and `apply-service.sh` build and activate the pinned local service with a health check and rollback on failure.
- `chat-panel/`, `build-chat-frontend.sh`, and `install-chat-frontend.mjs` patch, build, and activate the upstream composer frontend.
- `chat-panel/project-wizard.patch`, `patches/open-project.patch`, and `patches/workspace-access.patch` maintain the project wizard and host filesystem changes against the pinned upstream version.
- `tests/` contains the Codex event regression and the disposable API, browser, and WebSocket smoke test.

The local build completed. Thirteen targeted Codex runtime cases, the stock/patched differential smoke test, and the cited usage and monitor plugin tests passed. A full upstream TypeScript check was attempted and blocked by missing development type packages in the installed npm distribution. The package's frontend source was not part of the installed distribution. The target service passed health, runtime-path, and enabled-plugin checks. The user's live browser was not used for testing.

## Remaining work

Open items include a persistent Codex App Server chat backend with interactive approvals and delegated task status, tracing historical premature exits, multi-sample end-to-end benchmarking, a TwiCC-style unified quota dashboard, and end-to-end live Claude quota verification. The wider request also includes native history and recovery coverage, broader ECC hook parity, account management, Persian/Arabic mixed-direction Markdown, search and navigation improvements, and comprehensive multi-user and regression testing. Those remain outside this applied patch.
