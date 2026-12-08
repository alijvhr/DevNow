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
| `/root/.local/share/devnow` | DevNow installation with the live runtime and served frontend releases. |
| `/root/cloudcli-native` | Compatibility symlink used by the older systemd override. The DevNow installer uses the installation directory directly. |

Build and test changes in the development checkout. Deploy a selected release from the home installation directory. Verify the service with `curl -fsS http://127.0.0.1:3001/health` and resolve `/root/.local/share/devnow/runtime/dist/index.html` to confirm the frontend is served from the home installation.

## Claude Code and Codex plugins

The Agents settings panel uses authenticated provider-plugin endpoints separate from DevNow’s extension manager. Claude Code lists its configured marketplaces through the CLI and applies changes with user scope. Codex reads local marketplaces through App Server and uses its install and configuration APIs. Every mutation checks the provider catalog again and writes only the selected plugin’s state. Mutations within one provider are serialized.

## Release independence

The generated runtime identifies itself as `devnow` and ships a private copy of its dependencies. The server and browser report the selected DevNow version, and the frontend installer verifies that version before switching assets. The sidebar and About page check only `alijvhr/DevNow` for release notices. The release dialog links to the published release. The DevNow CLI rejects `update`, and the authenticated legacy update endpoint returns 403 with the DevNow release location. Provider CLI and plugin updates are separate features.

DevNow ports three fixes from CloudCLI UI [v1.37.12](https://github.com/siteboon/claudecodeui/releases/tag/v1.37.12) onto its pinned build baseline:

- The [routed-session send guard](https://github.com/siteboon/claudecodeui/pull/1932) checks the URL session against the bound composer before sending, queueing, steering, or issuing a side question. The URL owns the draft while session metadata resolves. Asynchronous sends and scheduling preserve newer edits and drafts from another chat.
- The [detached terminal lifetime fix](https://github.com/siteboon/claudecodeui/pull/1912) tracks last output and rechecks the current socket and terminal identity before cleanup. Tests use a virtual clock to cover quiet expiry, continuous output, and reconnect replay while keeping DevNow’s per-user shell isolation.
- The [transcript scroll fix](https://github.com/siteboon/claudecodeui/pull/1931) removes CSS placeholder heights from chat rows. DevNow’s lazy row renderer still controls off-screen rendering, and its sticky prompt, manual slide, and scroll-to-prompt logic operate independently of that CSS. The scroll regression covers streaming, wheel interaction, and prompt handoff.

## Host filesystem access

CloudCLI normally limits the project picker to `WORKSPACES_ROOT` and excludes system directories. On the trusted single-user host, the `99-devnow-workspaces.conf` systemd drop-in sets `WORKSPACES_ROOT=/` and `DEVNOW_ALLOW_SYSTEM_WORKSPACES=1`. The authenticated folder browser and project endpoints use the service account's filesystem permissions. The reverse proxy and CloudCLI sign-in still protect the endpoints. Agent tool approvals are configured separately.

The project wizard opts into opening existing directories through `POST /api/projects/create-project`. It reuses the existing project ID, registers an unlisted directory without changing its files, or creates a missing directory. A path that points to a file returns an error, and the clone flow continues to use its separate endpoint.

## Workspace and chat controls

The Files view requests the project root with `directory=.` and fetches only direct children for expanded folders. The API validates each requested directory against its project root. Recursive file lookup remains available to callers such as workspace-wide search. The matching server patch must be built into the installed runtime and loaded at service startup. An older server ignores the directory query and can return HTTP 413 even when the active frontend sends a shallow request. The Markdown editor renders the same draft in its live preview without remounting the editable source when the preview is toggled.

The built-in editor keeps its existing language support and loads additional CodeMirror parsers by filename when needed. The pinned language catalogue comes from `chat-panel/editor-dependencies.patch`.

CloudCLI's systemd service uses `OOMPolicy=continue` so a child process killed under memory pressure does not cause systemd to terminate unrelated sessions. Run production frontend builds outside the live service's control group and use a disk-backed checkout.

Agent Monitor can list a test fixture as a process because its signal tests launch an idle Node child with the executable name `claude`. The reported 3363331 was one of those fixtures, left behind by an orphaned Codex test command. The child runs until signalled, and its test runner had no deadline, so the following Codex Usage tests never started. The original stalled step could not be recovered from the surviving processes. Both suites passed when run independently with a deadline. Run the Agent Monitor suite with `timeout --kill-after=5s 40s node --test --test-timeout=12000 test/*.test.js` from its plugin checkout.

Claude and Codex report a failed completion if the provider interrupts a turn or the event stream ends before the terminal event. Claude also reports error results carried in success-shaped SDK messages. Explicit user cancellation follows the existing abort path. With `DEVNOW_CODEX_STEERING=1`, the Codex runtime keeps an App Server connection open and sends `turn/steer` with the active turn ID. It uses the SDK transport when the setting is omitted.

Claude keeps its SDK query attached after the initial response when background work is pending. When the last task finishes, the session stays busy while Claude sends its follow-up. This keeps queued messages from starting a new run before that reply. If the stream closes, fails, or reaches the 30-minute idle limit while the follow-up is pending, the runtime reports the interruption to connected chats and marks any outstanding tracked tasks as stopped. The initial response and its follow-up use the same chat run.

The composer reads Ponytail mode through the authenticated plugin proxy and highlights the reported value. It refreshes after chat state changes and every four seconds while visible. Ponytail 5.3.3 stores Claude mode per project and Codex mode per plugin installation, so the display follows that scope. New chats display the configured native default until a session exists.

The chat composer uses the workspace foreground and a transparent editing surface. CodeMirror replaces rendered Markdown markers in the editing view and continues lists in the input. Markers stay visible on any line the selection touches, and on a whole fenced block while the caret is inside it. Typing `` `code` `` or an opening fence no longer hides what was just typed. Before this change, an opening fence line disappeared as soon as it was typed. Drafts and sent messages retain the Markdown source.

`chat-panel/drafts.patch` makes unsent drafts survive reloads and restarts. Upstream stores each draft in `auth.db` under its session ID, or under `project:<id>` for a new chat, with a localStorage mirror and a one-second save debounce. The patch records unconfirmed scopes in `chat-drafts-pending`. They stay pending until the server accepts the text the page still shows, and a failed save retries every five seconds. On the next load, the hydrate keeps the local text for any scope that was pending when its request began, so the older server copy can't replace text typed just before a reload or while the server was down. The startup auth check only signs the user out on 401 or 403. A 502 or 503 from a restarting server keeps the token and the drafts. A new chat with a project model default stores its model and effort picks in `new-chat-picks:<project path>` until the chat creates its session. Existing sessions already persist their model, effort, and permission mode on the server.

Each user prompt is a sticky header within its own transcript turn. Scrolling across a turn boundary hands the header off to the adjacent prompt. During manual scrolling, the active sticky prompt slides up by the scroll distance toward the end and returns on reverse scrolling. Programmatic navigation leaves the prompt in view, and jumping to the latest prompt restores it immediately. The header uses the usual Markdown, attachments, and message actions, and `PinnedPrompt` clips the prompt text to seven lines without an inner scrollbar. **Show more** sits at the start of the bubble's footer row, passed down through `PromptClampContext`. It unpins the prompt so that it can expand in normal flow, and clicking the prompt scrolls to the start of its turn. No rule separates a prompt from its reply. Lazy rows mount their text without re-rendering the wrapper, so the overflow check also watches DOM mutations. The turn wrapper marks the prompt’s normal position for history navigation and search. On initial load the transcript pages back if the newest page contains only replies and tool messages. An opened chat follows the end of its transcript without the reserved space. The input event itself releases the view, before its scroll event fires. Wheel, arrow, page, and Home or End keys, touch drags, and scrollbar presses all count, so a resize from streamed output can't snap back a scroll that is still animating. An upward move always releases the view. A downward move releases it unless it is already at the end. A downward hand scroll that reaches the end switches back to following the end once the reply has outgrown the reserved space. While the view follows the end or the latest prompt, the pane sets `overflow-anchor: none`. With no reply rows yet, Chrome anchored on the empty spacer and shifted the view by every streamed chunk, which also dropped prompt alignment. Anchoring returns while the user reads elsewhere. When a new user prompt appears, or the user selects **Jump to latest prompt**, the transcript switches to prompt alignment. A new prompt is recognized by its intrinsic message key, not its index, because loading older pages shifts the index. That shift used to read as a sent prompt and could pin a freshly opened chat. It then reserves space beneath the latest short reply and adjusts it as the reply streams or the viewport resizes. The resize observer watches the `[data-chat-transcript]` column, not the pane's first child, which is the background-task and export header. After older messages load, the restore anchor is captured once the fetch returns. That anchor stays locked for 1.5 seconds while prepended rows replace their estimated heights; user scrolling updates the lock instead of being undone. A probe that wheel-scrolled 25 steps up, down, and at phone width found no off-step movement after the fix.

`ChatControlPanel` renders the subscription quota, Agent tasks, and Ponytail controls above the composer in two wrapping rows. The first row holds each quota window's bar, percentage, and reset countdown, with Agent tasks at the end. The second row holds the Ponytail mode segment and the Review and Audit actions. A screen reader still announces the active mode. Quota loads automatically while the chat is visible.

`chat-panel/chat-layout.patch` gives desktop the compact elements of the mobile layout. Inactive workspace tabs show only their icon and tooltip, and the header and tabs are shorter. User messages have no avatar. The token chip shows only the count, and the send hint is the send button's tooltip instead of a line under the composer. The patch also carries the transcript scroll, prompt toggle, and divider changes described above. Token usage stays in the composer toolbar, and the background-task strip and export menu stay in the transcript header as upstream. The **Chat information** popover contains only the installed Claude Usage, Codex Usage, GLM Usage, Agent Monitor, Project Stats, Token Cost Calculator, Scheduled Prompt, Ponytail, Sessions, and Task Queue plugins, which are removed from the top tab bar. Its trigger is next to the composer’s schedule button. The sidebar omits the community link in expanded, collapsed, and mobile layouts. Scheduled Prompt uses the same Lucide clock as the composer’s scheduling action, with the workspace’s foreground color.

The Agent tasks button reconciles the selected chat’s transcript, live tasks, and matching Claude Agent Monitor records every four seconds while chat is visible. Only running entries contribute to the badge. Shell rows need evidence of a background task from the runtime or an explicit task ID from Agent Monitor. The Codex badge also accepts running launches from the current transcript using the same classifier as its header, including after the parent turn ends. Older rows fetched solely for task history cannot create active entries by themselves. The popup shows compact titles, with elapsed time updated every second when a start time is available. History keeps past tasks and earlier transcript loading available on demand. It uses recorded lifecycle timestamps for duration where available. The separate subagent dialog reuses the transcript’s prompt, timeline, and result renderer, including its notice when the provider truncates a timeline.

The chat quota countdown uses the provider reset timestamp and refreshes once a minute while chat is visible. The weekday and 12-hour clock time use the browser’s time zone. Below the `sm` breakpoint, a single toolbar opens usage details, Ponytail commands, and agent tasks in dialogs. Usage and Ponytail share their existing data and refresh cycles with the desktop controls. The browser check at 320 px covers the one-row layout, quota details, task access, and sending a Ponytail command with an unsent draft in the composer.

Chromium checks the active task count, history and transcript access, session isolation, and elapsed time using the reported task start. It also exercises Markdown editing and submission, quota countdowns, folder expansion, project creation, Ponytail status, themes, and project model preferences. Server tests cover project confinement and a directory with 10,001 direct entries. Claude runtime tests exercise interruptions and queued sends with scripted SDK streams. The installed CLI and SDK also delivered a shell task's follow-up against a local fixture in place of the provider API.

The chat browser test checks that the prompt stays at the top while its reply streams, then follows the active turn as the pane scrolls backward and forward through history. It checks that the long prompt is clipped to seven lines without a scrollbar, that clicking it scrolls to its turn, and that Show more and Show less work. It checks that a burst of output longer than the viewport keeps the new prompt at the top, that output streamed during a wheel scroll doesn't snap the view back, and that scrolling down to the end follows later output. It checks that Show more is inside the prompt bubble and that the prompt has no bottom border. It reopens the chat at its end, scrolls up 20 px, and checks that a streamed reply doesn't pull the view back. The composer checks keep Markdown markers visible on the edited line and hide them once the caret leaves it. It checks that a draft typed just before a reload is still in the composer after the reload. It checks that the information trigger follows the schedule button and holds only dashboard links. It opens the menu using the mouse and keyboard and opens each dashboard with the current session. It then downloads a Markdown export, checks the background-task controls, and verifies the sidebar and scheduling icon.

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
