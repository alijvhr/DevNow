import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from '/root/node_modules/playwright/index.mjs';

const built = path.resolve(process.argv[2]);
const local = fileURLToPath(new URL('../', import.meta.url));
const fixture = await mkdtemp('/var/tmp/cloudcli-chat-panel-');
let child;
let browser;

try {
    const home = path.join(fixture, 'home');
    const project = path.join(home, 'project');
    const app = path.join(fixture, 'app');
    await mkdir(path.join(project, 'src'), { recursive: true });
    await writeFile(path.join(project, 'src', 'main.ts'), 'export const value = 1;\n');
    await writeFile(path.join(project, 'src', 'test.php'), '<?php\necho "highlighted";\n');
    await writeFile(path.join(project, '.gitignore'), 'src/local.txt\n');
    await writeFile(path.join(project, 'src', 'local.txt'), '');
    await writeFile(path.join(project, 'src', '.hidden'), '');
    const claudeMode = path.join(home, '.claude', 'ponytail-modes', createHash('sha256').update(project).digest('hex'));
    const codexMode = path.join(home, '.codex', 'plugins', 'data', 'ponytail-ponytail', '.ponytail-active');
    for (const [file, mode] of [[claudeMode, 'full'], [codexMode, 'ultra']]) {
        await mkdir(path.dirname(file), { recursive: true });
        await writeFile(file, mode);
    }
    await mkdir(app);
    await writeFile(path.join(home, 'auth.db'), '', { mode: 0o600 });
    for (const entry of ['dist-server', 'package.json', 'public']) {
        await cp(path.join(local, 'runtime', entry), path.join(app, entry), { recursive: true });
    }
    await symlink(path.join(local, 'runtime', 'node_modules'), path.join(app, 'node_modules'));
    await symlink(built, path.join(app, 'dist'));
    execFileSync(process.execPath, [path.join(local, 'install-plugins.mjs'), '--ponytail-only'], { env: { PATH: process.env.PATH, HOME: home } });
    execFileSync(process.execPath, [path.join(local, 'install-plugins.mjs'), '--ponytail-only'], { env: { PATH: process.env.PATH, HOME: home } });

    const listener = createServer();
    await new Promise((resolve) => listener.listen(0, '127.0.0.1', resolve));
    const { port } = listener.address();
    await new Promise((resolve) => listener.close(resolve));
    const origin = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [path.join(app, 'dist-server/server/modules/cli/cli.js'), 'start'], {
        cwd: home,
        env: {
            HOME: home, PATH: process.env.PATH, DATABASE_PATH: path.join(home, 'auth.db'),
            SERVER_PORT: String(port), HOST: '127.0.0.1', NODE_ENV: 'production', IS_SANDBOX: '1',
            CODEX_HOME: path.join(home, '.codex'),
            WORKSPACES_ROOT: '/', DEVNOW_ALLOW_SYSTEM_WORKSPACES: '1',
        },
        stdio: 'ignore',
        // Its own process group, so teardown also stops the tools it spawns.
        detached: true,
    });
    let healthy = false;
    for (let attempt = 0; attempt < 300; attempt += 1) {
        healthy = !!(await fetch(origin + '/health').catch(() => null))?.ok;
        if (healthy || child.exitCode !== null) break;
        await delay(100);
    }
    assert.ok(healthy, 'Disposable server did not become ready.');

    async function post(endpoint, payload, token) {
        const response = await fetch(origin + endpoint, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                ...(token ? { Authorization: `Bearer ${token}` } : {}),
            },
            body: JSON.stringify(payload),
        });
        assert.ok(response.ok, `${endpoint}: HTTP ${response.status}`);
        return response.json();
    }
    const homepage = await fetch(origin + '/', { headers: { Accept: 'text/html' } }).then((response) => response.text());
    assert.match(homepage, /<title>DevNow<\/title>/);
    const manifest = await fetch(origin + '/manifest.json').then((response) => response.json());
    assert.equal(manifest.name, 'DevNow');
    assert.equal(manifest.short_name, 'DevNow');
    const apiDocs = await fetch(origin + '/api-docs.html').then((response) => response.text());
    assert.match(apiDocs, /<title>DevNow - API Documentation<\/title>/);

    const { token } = await post('/api/auth/register', { username: 'chat-panel-test', password: randomUUID() });
    await post('/api/user/complete-onboarding', {}, token);
    const registered = await post('/api/projects/create-project', { path: project, customName: 'Chat Panel Test' }, token);
    const sessions = {};
    for (const provider of ['codex', 'claude']) {
        const result = await post('/api/providers/sessions', { provider, projectPath: project, initialMessage: `Test ${provider}` }, token);
        sessions[provider] = result.data.sessionId;
    }

    browser = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
    const page = await browser.newPage({ serviceWorkers: 'block', locale: 'en-US', timezoneId: 'UTC', colorScheme: 'light' });
    await page.clock.setFixedTime(new Date('2026-12-01T16:10:00Z'));
    await page.addInitScript((value) => localStorage.setItem('auth-token', value), token);
    // Nothing may leave the app's own origin but the (routed) GitHub release check.
    const releaseCheck = 'https://api.github.com/repos/alijvhr/DevNow/releases/latest';
    const foreignRequests = [];
    const appBugs = [];
    page.on('request', (request) => {
        const url = request.url();
        if (!url.startsWith(origin + '/') && !/^(data|blob):/.test(url) && url !== releaseCheck) foreignRequests.push(url);
    });
    await page.route(origin + '/health', (route) => route.fulfill({
        json: { status: 'ok', version: '0.0.0', installMode: 'npm' },
    }));
    await page.route('https://api.github.com/repos/alijvhr/DevNow/releases/latest', (route) => route.fulfill({
        headers: { 'Access-Control-Allow-Origin': '*' },
        json: { tag_name: 'v0.0.0' },
    }));
    const informationPlugins = [
        ['claude-usage', 'Claude Usage'], ['codex-usage', 'Codex Usage'], ['agent-monitor', 'Agent Monitor'],
        ['glm-usage', 'GLM Usage'], ['project-stats', 'Project Stats'], ['token-cost-calculator', 'Token Cost Calculator'],
        ['workspace-scheduled-prompts', 'Scheduled Prompt'], ['session-manager', 'Sessions'], ['task-queue', 'Task Queue'],
        ['ponytail-controls', 'Ponytail'],
    ];
    const fixturePlugins = new Set();
    await page.route('**/api/plugins', async (route) => {
        const response = await route.fetch();
        const data = await response.json();
        const installed = new Set(data.plugins.map((plugin) => plugin.name));
        const plugins = informationPlugins.filter(([name]) => !installed.has(name))
            .map(([name, displayName]) => (fixturePlugins.add(name), [name, displayName]))
            .map(([name, displayName]) => ({ name, displayName, entry: 'fixture.js', icon: '', enabled: true, slot: 'tab' }));
        await route.fulfill({ response, json: { ...data, plugins: [...data.plugins, ...plugins] } });
    });
    await page.route('**/api/plugins/*/assets/fixture.js', (route) => {
        const name = new URL(route.request().url()).pathname.split('/')[3];
        return route.fulfill({ contentType: 'application/javascript', body: `
            export function mount(container, api) {
                container.textContent = ${JSON.stringify(name)} + ': ' + api.context.session.id;
            }
        ` });
    });
    const outbound = [];
    let chatSocket;
    let asyncQuestionSteer;
    // Keep the real socket connection for status/replay while intercepting turns before any inference.
    await page.routeWebSocket(/\/ws\?/, (socket) => {
        chatSocket = socket;
        const server = socket.connectToServer();
        socket.onMessage(async (message) => {
            const frame = JSON.parse(String(message));
            if (frame.type === 'chat.send' || frame.type === 'chat.edit-send') {
                outbound.push(frame);
                if (frame.content === '/ponytail:ponytail lite') await writeFile(claudeMode, 'lite');
            } else if (frame.type === 'chat.steer' && frame.content.startsWith('<send_user_message_question_reply>')) {
                asyncQuestionSteer = frame;
            } else server.send(message);
        });
    });

    await page.route('**/api/plugins/codex-usage/rpc/rate-limits', (route) => route.fulfill({ json: {
        limits: [{ id: 'codex', windows: [
            { windowDurationMins: 300, usedPercent: 25, resetsAt: '2026-12-03T01:00:00Z' },
            { windowDurationMins: 10080, usedPercent: 60, resetsAt: '2026-12-04T20:10:00Z' },
        ] }],
    } }));
    await page.route('**/api/plugins/claude-usage/rpc/live', (route) => {
        return route.fulfill({ json: {
            limits: [{ kind: 'session', percent: 35 }, { kind: 'weekly_all', percent: 84 }],
        } });
    });
    let olderPromptPageRequested = false;
    let codexSubagentFinished = false;
    // The pane may fill itself with the oldest page early, which would leave no older tasks to load; hold it back.
    let releaseOldestPage;
    const oldestPageReleased = new Promise((resolve) => { releaseOldestPage = resolve; });
    await page.route(`**/api/providers/sessions/${sessions.codex}/messages**`, async (route) => {
        const query = new URL(route.request().url()).searchParams;
        const complete = !query.has('limit');
        const offset = Number(query.get('offset'));
        const recent = {
            id: 'tool-message', kind: 'tool_use', role: 'assistant', provider: 'codex',
            timestamp: '2026-12-01T15:00:00Z', sessionId: sessions.codex, toolId: 'child-tool', toolName: 'spawn_agent',
            subagent: { id: 'child-test', name: 'Test migration agent', status: codexSubagentFinished ? 'completed' : 'running', model: 'gpt-6.2-sol' },
            subagentTools: [{ kind: 'text', content: 'Verified migration path' }],
        };
        const result = {
            id: 'tool-result', kind: 'tool_result', provider: 'codex', sessionId: sessions.codex,
            toolId: 'child-tool', timestamp: '2026-12-01T15:00:14Z', content: 'Migration checked.',
        };
        const older = {
            ...recent, id: 'old-message', toolId: 'old-tool', timestamp: '2026-12-01T14:00:00Z',
            subagent: { id: 'old-agent', name: 'Earlier research agent', status: 'completed' },
            subagentTools: [],
        };
        const latestPrompt = {
            id: 'latest-prompt', kind: 'text', role: 'user', provider: 'codex',
            timestamp: '2026-12-01T14:58:00Z', sessionId: sessions.codex, content: 'Check the migration',
        };
        const oldPrompt = {
            ...latestPrompt, id: 'old-prompt', timestamp: '2026-12-01T14:10:00Z',
            content: Array.from({ length: 12 }, () => 'Research the migration.').join('\n\n'),
        };
        const oldReply = {
            ...latestPrompt, id: 'old-reply', timestamp: '2026-12-01T14:30:00Z', role: 'assistant',
            content: Array.from({ length: 20 }, (_, index) => `Research finding ${index + 1}.`).join('\n\n'),
        };
        const firstPrompt = {
            ...latestPrompt, id: 'first-prompt', timestamp: '2026-12-01T13:55:00Z', content: 'Review the migration requirements',
        };
        const shortReply = {
            ...latestPrompt, id: 'short-reply', timestamp: '2026-12-01T15:00:10Z', role: 'assistant', content: 'Migration is ready.',
        };
        const latest = codexSubagentFinished ? [recent, shortReply, result] : [recent, shortReply];
        const pages = [latest, [oldPrompt, oldReply, latestPrompt], [firstPrompt, older]];
        const pageIndex = offset === 0 ? 0 : offset === latest.length ? 1 : 2;
        if (!complete && pageIndex === 1) olderPromptPageRequested = true;
        if (!complete && pageIndex === 2) await oldestPageReleased;
        return route.fulfill({ json: {
            success: true,
            data: { total: 9, hasMore: !complete && pageIndex < 2, tokenUsage: { used: 9000, context: 3000, total: 10000 },
                messages: complete ? [...pages].reverse().flat() : pages[pageIndex] },
        } });
    });
    await page.route(`**/api/providers/sessions/${sessions.claude}/provider-id`, (route) => route.fulfill({ json: {
        success: true, data: { sessionId: 'native-test-claude' },
    } }));
    await page.route(`**/api/providers/sessions/${sessions.claude}/messages**`, (route) => route.fulfill({ json: {
        success: true, data: { total: 1, hasMore: false, messages: [{
            id: 'suite-prompt', kind: 'text', role: 'user', provider: 'claude',
            timestamp: '2026-12-01T16:09:45Z', sessionId: sessions.claude, content: 'Run the test suite',
        }] },
    } }));
    let shellRunning = true;
    const shellStartedAt = Date.parse('2026-12-01T16:09:48Z');
    await page.route('**/api/providers/sessions/running', (route) => route.fulfill({ json: {
        success: true, data: { sessions: shellRunning ? [{
            sessionId: sessions.claude, background: true, startedAt: shellStartedAt, canInterrupt: false,
            tasks: [{
                taskId: 'suite-task', toolUseId: 'suite-tool', taskType: 'local_bash', description: 'Run test suite',
                startedAt: shellStartedAt,
            }],
        }] : [] },
    } }));
    await page.route('**/api/plugins/agent-monitor/rpc/status?finished=1', (route) => route.fulfill({ json: {
        supported: true, processes: [
            { pid: 100, sessionId: 'native-test-claude', agents: [], shells: [
                ...(shellRunning ? [{ pid: 300, taskId: 'suite-task', background: true, command: 'npm test -- --reporter=verbose', startedAt: Date.parse('2026-12-01T15:06:48Z') }] : []),
                { pid: 301, background: true, command: 'Ordinary foreground command', startedAt: Date.parse('2026-12-01T15:06:48Z') },
            ] },
            { pid: 101, sessionId: 'other-session', agents: [{ id: 'other-agent', description: 'Wrong session agent' }], shells: [] },
        ],
    } }));

    const byButton = (name) => page.getByRole('button', { name, exact: true });
    const addLabel = 'Add files, commands and more';
    const addMenu = page.getByRole('menu', { name: addLabel, exact: true });
    const openAddMenu = () => byButton(addLabel).click();
    const chooseAdd = async (name, role = 'menuitem') => {
        await openAddMenu();
        await addMenu.getByRole(role, { name, exact: true }).click();
    };
    const chatOptions = byButton('Chat options and tools');
    const chooseChatOption = async (name, role = 'menuitem') => {
        await chatOptions.click();
        await page.getByRole(role, { name, exact: true }).click();
    };
    // The level is read once each time the menu opens.
    const expectPonytailLevel = async (name) => {
        await openAddMenu();
        await addMenu.getByRole('menuitemradio', { name, exact: true, checked: true }).waitFor();
        await page.keyboard.press('Escape');
        await addMenu.waitFor({ state: 'hidden' });
    };
    const usageButton = page.getByRole('button', { name: /of context used\. Show context and limits$/ });
    const usageReport = page.getByRole('region', { name: 'Token usage report', exact: true });
    const meter = (name) => usageReport.getByRole('progressbar', { name, exact: true });
    const copiedSessionId = async () => {
        await page.evaluate(() => {
            window.copiedSessionId = null;
            navigator.clipboard.writeText = async (text) => { window.copiedSessionId = text; };
        });
        await chooseChatOption('Copy session ID');
        return page.evaluate(() => window.copiedSessionId);
    };

    const devnowReleaseCheck = page.waitForRequest(releaseCheck);
    const pendingCodexId = page.waitForResponse(origin + `/api/providers/sessions/${sessions.codex}/provider-id`);
    await page.goto(origin + '/session/' + sessions.codex);
    await devnowReleaseCheck;
    assert.equal((await pendingCodexId).status(), 409);
    await expectPonytailLevel('Ultra');
    const nativeCodexId = '01a00000-0000-7000-8000-000000000001';
    const fixtureDatabase = new DatabaseSync(path.join(home, 'auth.db'));
    fixtureDatabase.exec('PRAGMA busy_timeout = 5000');
    try {
        fixtureDatabase.prepare('UPDATE sessions SET provider_session_id = ? WHERE session_id = ?')
            .run(nativeCodexId, sessions.codex);
    } finally {
        fixtureDatabase.close();
    }
    chatSocket.send(JSON.stringify({
        kind: 'session_upserted', provider: 'codex', sessionId: sessions.codex, providerSessionId: nativeCodexId,
        session: { id: sessions.codex, summary: 'Test codex' }, project: null,
    }));
    assert.equal(await copiedSessionId(), nativeCodexId);

    // The context button opens the limits; the token report is fetched only once its details are opened.
    const usageRequests = [];
    await page.route(`**/api/system/usage-report/${sessions.codex}`, (route) => {
        usageRequests.push(route.request().url());
        return route.fulfill({ json: {
            provider: 'codex', estimated: true, contextHint: null,
            totals: { input: 12345, output: 678, cacheRead: 0, cacheWrite: 0, reasoning: 0, turns: 1, requests: 2, subagentInput: 0, subagentOutput: 0 },
            turns: [{ n: 1, at: null, prompt: 'Check the migration', input: 12345, output: 678, cacheRead: 0, cacheWrite: 0, reasoning: 0, requests: 2, subagent: { input: 0, output: 0, requests: 0 } }],
            context: { source: 'estimate', model: 'gpt', total: 3000, max: 10000, categories: [{ id: 'system', name: 'System prompt', tokens: 3000, kind: 'used' }],
                memoryFiles: [{ path: '/work/AGENTS.md', type: 'Project', tokens: 100 }], skills: [], agents: [], mcpTools: [], plugins: [] },
        } });
    });
    await usageButton.click();
    await meter('5-hour limit').waitFor({ timeout: 20_000 });
    await meter('Context').waitFor();
    assert.equal(await meter('5-hour limit').getAttribute('aria-valuenow'), '25');
    assert.equal(await meter('Weekly limit').getAttribute('aria-valuenow'), '60');
    await usageReport.getByText('Resets in 3d 4h, Friday 8:10pm', { exact: true }).waitFor();
    assert.doesNotMatch(await usageButton.innerText(), /limit/);
    assert.equal(await usageButton.getAttribute('aria-expanded'), 'true');
    assert.equal(await page.getByRole('dialog').count(), 0);
    assert.equal(usageRequests.length, 0);
    await usageReport.getByText('Token details', { exact: true }).click();
    await usageReport.getByRole('definition').filter({ hasText: '12.3k' }).waitFor();
    await usageReport.getByText('Estimated', { exact: true }).waitFor();
    await usageReport.getByText('System prompt').waitFor();
    assert.equal(await usageReport.getByText('Recount exactly').count(), 0);
    const box = await usageReport.boundingBox();
    assert.ok(box.x >= 0 && box.x + box.width <= page.viewportSize().width);
    const before = usageRequests.length;
    await page.evaluate((id) => window.dispatchEvent(new CustomEvent('devnow:context-usage', { detail: id })), sessions.codex);
    await delay(300);
    assert.equal(usageRequests.length, before + 1);
    await page.keyboard.press('Escape');
    await usageReport.waitFor({ state: 'hidden' });
    await page.unroute(`**/api/system/usage-report/${sessions.codex}`);

    const chatTab = page.getByRole('tab', { name: 'Chat', exact: true });
    for (const [name, label] of informationPlugins) {
        assert.equal(await page.getByRole('tab', { name: label, exact: true }).count(), 0);
        await chooseChatOption(label, 'menuitemradio');
        if (fixturePlugins.has(name)) await page.getByText(`${name}: ${sessions.codex}`, { exact: true }).waitFor();
        else await page.locator('[role="tab"][aria-selected="false"]').filter({ hasText: /^Chat$/ }).waitFor();
        assert.equal(await chatTab.getAttribute('tabindex'), '0');
        await chatTab.click();
    }
    await page.getByRole('heading', { name: 'DevNow', exact: true }).waitFor();
    assert.doesNotMatch(await page.title(), /CloudCLI/);

    const pane = page.locator('.chat-messages-pane');
    const waitForPromptAtTop = (content) => page.waitForFunction((text) => {
        const transcript = document.querySelector('.chat-messages-pane');
        return Array.from(transcript?.querySelectorAll('[data-chat-turn-prompt]') ?? []).some((prompt) =>
            prompt.textContent.includes(text)
            && Math.abs(prompt.getBoundingClientRect().top - transcript.getBoundingClientRect().top) <= 2);
    }, content);
    const scrollIntoTurn = (timestamp, offset) => pane.locator(`[data-chat-turn][data-message-timestamp="${timestamp}"]`)
        .evaluate((turn, offset) => {
            const viewport = turn.closest('.chat-messages-pane');
            viewport.scrollTop += turn.getBoundingClientRect().top - viewport.getBoundingClientRect().top + offset;
        }, offset);
    // An opened chat starts at the end of its transcript.
    await page.waitForFunction(() => {
        const viewport = document.querySelector('.chat-messages-pane');
        return viewport.scrollHeight > viewport.clientHeight
            && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2;
    });
    assert.ok(olderPromptPageRequested);
    assert.equal(await pane.getByText('Check the migration', { exact: true }).count(), 1);

    await byButton('Hide sidebar').click();
    await byButton('Show sidebar').click();

    await byButton('Settings').click();
    await page.getByRole('menuitem', { name: 'All settings', exact: true }).click();
    await byButton('Appearance').click();
    const theme = page.getByRole('combobox', { name: 'Theme', exact: true });
    assert.equal(await theme.inputValue(), 'system');
    await theme.selectOption('dark');
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    await theme.selectOption('light');
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));
    await theme.selectOption('system');
    await page.emulateMedia({ colorScheme: 'dark' });
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'));
    await page.emulateMedia({ colorScheme: 'light' });
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'));
    await page.keyboard.press('Escape');
    console.log('DevNow branding, context and limits, information tools, and theme switching verified in Chromium.');

    const taskButton = page.getByRole('button', { name: /^\d+ agent tasks?$/ });
    const codexTasksStrip = page.getByRole('status', { name: 'Background tasks', exact: true });
    await codexTasksStrip.waitFor();
    await byButton('1 agent task').click();
    const popup = page.getByRole('dialog', { name: 'Subagents and background tasks' });
    await popup.getByText('Test migration agent', { exact: true }).waitFor();
    // This completion is only recorded in history; the socket emits no event.
    codexSubagentFinished = true;
    await codexTasksStrip.waitFor({ state: 'hidden', timeout: 12_000 });
    await popup.getByText('No active tasks.', { exact: true }).waitFor({ timeout: 8_000 });
    assert.equal(await popup.getByText('Test migration agent', { exact: true }).count(), 0);
    assert.equal(await popup.getByRole('button', { name: 'Load older tasks', exact: true }).count(), 0);
    await popup.getByRole('button', { name: 'History', exact: true }).click();
    const subagents = popup.getByRole('region', { name: 'Subagents', exact: true });
    const migrationAgent = subagents.getByRole('button', { name: /Test migration agent/ });
    await migrationAgent.getByText('gpt-6.2-sol', { exact: true }).waitFor();
    await migrationAgent.getByText('14s', { exact: true }).waitFor();
    await migrationAgent.click();
    const agentDialog = page.getByRole('dialog', { name: 'Test migration agent', exact: true });
    await agentDialog.getByText('Verified migration path', { exact: true }).waitFor();
    await agentDialog.getByRole('button', { name: 'Back to tasks' }).click();
    await popup.getByRole('button', { name: 'Load older tasks', exact: true }).click();
    await popup.getByText('Earlier research agent', { exact: true }).waitFor();
    releaseOldestPage();
    await popup.getByRole('button', { name: 'Close', exact: true }).click();
    assert.equal(await popup.count(), 0);
    await taskButton.waitFor({ state: 'detached' });
    await chooseChatOption('Export chat');
    const exportDialog = page.getByRole('dialog');
    for (const format of [/^Web page/, /^JSON/]) await exportDialog.getByRole('button', { name: format }).waitFor();
    const download = page.waitForEvent('download');
    await exportDialog.getByRole('button', { name: /^Markdown/ }).click();
    assert.match((await download).suggestedFilename(), /\.md$/);
    if (await exportDialog.count()) await page.keyboard.press('Escape');
    await exportDialog.waitFor({ state: 'hidden' });
    await chooseAdd('Audit project');
    for (let attempt = 0; attempt < 50 && !outbound.length; attempt += 1) await delay(100);
    assert.deepEqual(outbound.map(({ sessionId, content }) => ({ sessionId, content })), [
        { sessionId: sessions.codex, content: '$ponytail-audit' },
    ]);
    await waitForPromptAtTop('$ponytail-audit');
    function streamCodexReply(content) {
        chatSocket.send(JSON.stringify({
            kind: 'stream_delta', sessionId: sessions.codex, provider: 'codex', content,
        }));
    }
    streamCodexReply(Array.from({ length: 45 }, (_, index) => `Audit finding ${index + 1}.\n\n`).join(''));
    await pane.getByText('Audit finding 45.', { exact: true }).waitFor();
    await waitForPromptAtTop('$ponytail-audit');
    const promptOffset = () => pane.evaluate((element) => element.querySelector('[data-latest-user-anchor]').getBoundingClientRect().top
        - element.getBoundingClientRect().top);
    // A burst of output that outgrows the viewport keeps the new prompt at the top.
    assert.ok(Math.abs(await promptOffset()) <= 2, `Prompt moved ${await promptOffset()}px from the top.`);
    const auditPaneBox = await pane.boundingBox();
    await page.mouse.move(auditPaneBox.x + auditPaneBox.width / 2, auditPaneBox.y + auditPaneBox.height / 2);
    // Output streamed while a hand scroll is still moving does not snap the view back.
    await page.mouse.wheel(0, 300);
    streamCodexReply('Streamed during a scroll.\n\n');
    await pane.getByText('Streamed during a scroll.', { exact: true }).waitFor();
    await delay(300);
    assert.ok(await promptOffset() < -200, 'Streamed output pulled the view back to the prompt.');
    const jumpToLatest = page.getByRole('button', { name: 'Jump to latest prompt', exact: true });
    await jumpToLatest.waitFor();
    streamCodexReply('Final audit finding.');
    await pane.getByText('Final audit finding.', { exact: true }).waitFor();
    assert.ok(await promptOffset() < -200);
    // Scrolling down to the end by hand follows the streamed output.
    await page.mouse.wheel(0, 5000);
    await page.waitForFunction(() => {
        const viewport = document.querySelector('.chat-messages-pane');
        return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2;
    });
    streamCodexReply(Array.from({ length: 10 }, (_, index) => `Followed output ${index + 1}.\n\n`).join(''));
    await pane.getByText('Followed output 10.', { exact: true }).waitFor();
    await delay(300);
    assert.ok(await pane.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight <= 2),
        'The view stopped following the end after scrolling down to it.');
    await scrollIntoTurn('2026-12-01T14:58:00Z', 12);
    await waitForPromptAtTop('Check the migration');
    await scrollIntoTurn('2026-12-01T14:10:00Z', 200);
    await waitForPromptAtTop('Research the migration.');
    const longPrompt = pane.locator('[data-chat-turn-prompt]').filter({ hasText: 'Research the migration.' });
    const promptText = longPrompt.locator('.prose');
    const clampState = () => promptText.evaluate((text) => ({
        lines: Math.round(text.clientHeight / parseFloat(getComputedStyle(text).lineHeight)),
        clipped: text.scrollHeight > text.clientHeight + 1,
        scrollable: Array.from(text.closest('[data-chat-turn-prompt]').querySelectorAll('*'))
            .some((node) => /auto|scroll/.test(getComputedStyle(node).overflowY)),
    }));
    const collapsed = await clampState();
    assert.ok(collapsed.lines <= 7 && collapsed.clipped && !collapsed.scrollable, JSON.stringify(collapsed));
    const turnAtTop = () => page.waitForFunction(() => {
        const viewport = document.querySelector('.chat-messages-pane');
        const turn = viewport.querySelector('[data-chat-turn][data-message-timestamp="2026-12-01T14:10:00Z"]');
        return Math.abs(turn.getBoundingClientRect().top - viewport.getBoundingClientRect().top) <= 2;
    });
    await promptText.click();
    await turnAtTop();
    const showMore = longPrompt.getByRole('button', { name: 'Show more', exact: true });
    // The toggle sits in the bubble's footer, and no rule separates the prompt from its reply.
    assert.ok(await showMore.evaluate((button) => button.parentElement.parentElement.contains(
        button.closest('[data-chat-turn-prompt]').querySelector('.prose'))));
    assert.equal(await longPrompt.evaluate((prompt) => getComputedStyle(prompt).borderBottomWidth), '0px');
    // Scrolling down makes the pinned prompt yield space; reversing reveals it.
    await pane.hover();
    await page.mouse.wheel(0, 30);
    await page.waitForFunction(() => {
        const prompt = document.querySelector('[data-chat-turn][data-message-timestamp="2026-12-01T14:10:00Z"] [data-chat-turn-prompt]');
        return prompt.getBoundingClientRect().top < prompt.closest('.chat-messages-pane').getBoundingClientRect().top - 10;
    });
    await page.mouse.wheel(0, -30);
    await waitForPromptAtTop('Research the migration.');
    await showMore.click();
    assert.equal((await clampState()).clipped, false);
    await longPrompt.getByRole('button', { name: 'Show less', exact: true }).click();
    await showMore.waitFor();
    await turnAtTop();
    await pane.evaluate((element) => { element.scrollTop = 0; });
    await scrollIntoTurn('2026-12-01T13:55:00Z', 8);
    await waitForPromptAtTop('Review the migration requirements');
    await scrollIntoTurn('2026-12-01T14:10:00Z', 200);
    await waitForPromptAtTop('Research the migration.');
    await scrollIntoTurn('2026-12-01T14:58:00Z', 12);
    await waitForPromptAtTop('Check the migration');
    await jumpToLatest.click();
    await waitForPromptAtTop('$ponytail-audit');

    const desktopViewport = page.viewportSize();
    await page.setViewportSize({ width: 390, height: 844 });
    const tabBoxes = await Promise.all(['Chat', 'Terminal', 'Files', 'Changes']
        .map((name) => page.getByRole('tab', { name, exact: true }).boundingBox()));
    const optionsBox = await chatOptions.boundingBox();
    assert.ok(tabBoxes.every((tab) => tab.y === tabBoxes[0].y && tab.y >= optionsBox.y + optionsBox.height && tab.x + tab.width <= 390),
        JSON.stringify(tabBoxes));
    await byButton('Open menu').click();
    const chatList = page.getByRole('navigation', { name: 'Chats and projects' });
    await chatList.waitFor();
    assert.equal(Math.round((await chatList.boundingBox()).width), 390);
    const bottomNewChat = chatList.getByRole('button', { name: 'New chat', exact: true }).filter({ visible: true });
    assert.equal(await bottomNewChat.count(), 1);
    assert.ok((await bottomNewChat.boundingBox()).y > 700);
    await byButton('Hide sidebar').click();
    await chatList.waitFor({ state: 'hidden' });
    await scrollIntoTurn('2026-12-01T14:10:00Z', 200);
    await waitForPromptAtTop('Research the migration.');
    await jumpToLatest.click();
    await waitForPromptAtTop('$ponytail-audit');
    await page.setViewportSize(desktopViewport);
    // A small scroll up from the end of an opened chat holds while a reply streams.
    await page.goto(origin + '/session/' + sessions.codex);
    const gapToEnd = () => pane.evaluate((element) => element.scrollHeight - element.scrollTop - element.clientHeight);
    await page.waitForFunction(() => {
        const viewport = document.querySelector('.chat-messages-pane');
        return viewport?.querySelector('[data-chat-turn]') && viewport.scrollHeight > viewport.clientHeight
            && viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight <= 2;
    });
    const paneBox = await pane.boundingBox();
    await page.mouse.move(paneBox.x + paneBox.width - 8, paneBox.y + paneBox.height / 2);
    await page.mouse.wheel(0, -20);
    await page.waitForFunction(() => {
        const viewport = document.querySelector('.chat-messages-pane');
        return viewport.scrollHeight - viewport.scrollTop - viewport.clientHeight >= 15;
    });
    streamCodexReply(Array.from({ length: 10 }, (_, index) => `Streamed while reading ${index + 1}.\n\n`).join(''));
    await pane.getByText('Streamed while reading 10.', { exact: true }).waitFor();
    await delay(300);
    assert.ok(await gapToEnd() >= 15, 'The streamed reply pulled the view back to the end.');
    console.log('Sticky prompt handoff across four turns, export, sidebar, and the phone layout verified in Chromium.');

    const sendCodexToolEvent = (event) => chatSocket.send(JSON.stringify({
        sessionId: sessions.codex, provider: 'codex', timestamp: new Date().toISOString(), ...event,
    }));
    const commandUse = {
        kind: 'tool_use', id: 'live-command', toolId: 'live-command', toolName: 'Bash',
        toolInput: { command: 'printf "fixture output"' },
    };
    sendCodexToolEvent({ ...commandUse, status: 'in_progress' });
    const commandRow = pane.locator('[id="tool-result-live-command"]');
    await commandRow.locator('.animate-spin').waitFor();
    sendCodexToolEvent({ ...commandUse, status: 'in_progress' });
    sendCodexToolEvent({
        kind: 'tool_result', id: 'live-command-result', toolId: 'live-command', content: 'Partial output',
    });
    await commandRow.getByRole('button').filter({ hasText: 'printf' }).press('Enter');
    await commandRow.getByText('Partial output', { exact: true }).waitFor();
    await commandRow.locator('.animate-spin').waitFor();
    sendCodexToolEvent({ ...commandUse, status: 'completed' });
    sendCodexToolEvent({
        kind: 'tool_result', id: 'live-command-result', toolId: 'live-command', content: 'Final output',
    });
    await commandRow.getByText('Final output', { exact: true }).waitFor();
    assert.equal(await commandRow.count(), 1);
    await commandRow.locator('.animate-spin').waitFor({ state: 'hidden' });
    sendCodexToolEvent({
        kind: 'tool_use', id: 'live-edit', toolId: 'live-edit', toolName: 'Edit', status: 'completed',
        toolInput: { file_path: 'fixture-completed.txt', old_string: 'before', new_string: 'after' },
    });
    const completedEdit = pane.getByRole('button', { name: 'fixture-completed.txt', exact: true }).first();
    await completedEdit.waitFor();
    assert.equal(await completedEdit.locator('..').getByText('Running', { exact: true }).count(), 0);
    console.log('Chromium verified that Codex tool progress and completion update a single transcript row.');

    await page.goto(origin + '/session/' + sessions.claude);
    await expectPonytailLevel('Full');
    assert.equal(await copiedSessionId(), 'native-test-claude');
    await usageButton.filter({ hasText: 'Weekly limit 84%' }).waitFor({ timeout: 20_000 });
    await usageButton.click();
    assert.equal(await meter('5-hour limit').getAttribute('aria-valuenow'), '35');
    assert.equal(await meter('Weekly limit').getAttribute('aria-valuenow'), '84');
    await page.keyboard.press('Escape');
    await usageReport.waitFor({ state: 'hidden' });
    const activeTasks = byButton('1 agent task');
    await activeTasks.waitFor();
    await page.getByRole('status', { name: 'Background tasks', exact: true })
        .getByText('Run test suite', { exact: true }).waitFor();
    // During background work Steer sends into the held process instead of replacing it.
    const backgroundDraft = page.locator('form .cm-content[contenteditable=true]:visible').first();
    await backgroundDraft.fill('Steer over background work');
    await page.getByRole('button', { name: 'Send options' }).click();
    await page.getByRole('menuitem', { name: /Steer.*background work keeps running/ }).waitFor();
    await page.keyboard.press('Escape');
    await backgroundDraft.fill('');
    await activeTasks.click();
    const backgroundTasks = popup.getByRole('region', { name: 'Background tasks', exact: true });
    await backgroundTasks.getByText('Run test suite', { exact: true }).waitFor();
    await backgroundTasks.getByText('12s', { exact: true }).waitFor();
    await page.clock.setFixedTime(new Date('2026-12-01T16:10:01Z'));
    await backgroundTasks.getByText('13s', { exact: true }).waitFor();
    assert.equal(await backgroundTasks.locator('summary').count(), 0);
    assert.doesNotMatch(await backgroundTasks.innerText(), /npm test|reporter|300|Ordinary foreground command/);
    assert.equal(await popup.getByText('Wrong session agent', { exact: true }).count(), 0);
    shellRunning = false;
    await popup.getByRole('region', { name: 'Background tasks', exact: true }).waitFor({ state: 'hidden' });
    await page.keyboard.press('Escape');
    await popup.waitFor({ state: 'hidden' });
    await taskButton.waitFor({ state: 'detached' });
    const draft = page.locator('form .cm-content[contenteditable=true]').first();
    for (const colorScheme of ['light', 'dark']) {
        await page.emulateMedia({ colorScheme });
        await page.waitForFunction((dark) => document.documentElement.classList.contains('dark') === dark, colorScheme === 'dark');
        // Colors fade between themes, so wait for the editor to settle on the composer's.
        await page.waitForFunction((element) => {
            const editor = element.closest('.cm-editor');
            const body = element.closest('[data-slot="prompt-input-body"]');
            return getComputedStyle(editor).backgroundColor === 'rgba(0, 0, 0, 0)'
                && getComputedStyle(element).color === getComputedStyle(body).color;
        }, await draft.elementHandle());
    }
    await page.emulateMedia({ colorScheme: 'light' });
    await draft.click();
    await page.keyboard.insertText('# Heading');
    const heading = draft.locator('.cm-line span').filter({ hasText: 'Heading' }).first();
    assert.ok(parseFloat(await heading.evaluate((element) => getComputedStyle(element).fontSize)) > 14);
    // Markers stay visible on the line being edited and hide once the caret leaves it.
    assert.equal(await draft.innerText(), '# Heading');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.insertText('Use `npm test` here');
    assert.equal(await draft.innerText(), 'Heading\nUse `npm test` here');
    await page.keyboard.press('Shift+Enter');
    assert.match(await draft.innerText(), /^Heading\nUse npm test here\n+$/);
    const inlineCode = draft.getByText('npm test', { exact: true });
    assert.match(await inlineCode.evaluate((element) => getComputedStyle(element).fontFamily), /monospace/);
    await page.keyboard.insertText('```');
    assert.match(await draft.innerText(), /```$/);
    const draftSource = () => draft.evaluate((editor) => editor.closest('form').querySelector('textarea[aria-hidden="true"]').value);
    for (const [shortcut, marker] of [
        ['Backquote', '`'], ['Control+b', '**'], ['Control+i', '*'], ['Control+Shift+x', '~~'], ['Control+e', '`'],
    ]) {
        await page.keyboard.press('Control+A');
        await page.keyboard.insertText('formatted');
        await page.keyboard.press('Shift+Home');
        await page.keyboard.press(shortcut);
        assert.equal(await draftSource(), `${marker}formatted${marker}`);
    }
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('Use ');
    await page.keyboard.press('Backquote');
    await page.keyboard.insertText('inline');
    assert.equal(await draftSource(), 'Use `inline`');
    await page.keyboard.press('Backquote');
    await page.keyboard.insertText(' here');
    assert.equal(await draftSource(), 'Use `inline` here');
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('- first');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.insertText('second');
    assert.equal(await draft.innerText(), '• first\n• second');
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Backquote');
    await page.keyboard.press('Backquote');
    await page.keyboard.press('Backquote');
    await page.keyboard.insertText('js');
    await page.keyboard.press('Shift+Enter');
    await page.keyboard.press('Tab');
    await page.keyboard.insertText('const n = 1;');
    const header = draft.locator('.cm-composer-code-header');
    assert.equal(await header.innerText(), 'JavaScript');
    const code = draft.locator('.cm-composer-code .cm-composer-keyword').getByText('const', { exact: true });
    assert.ok(parseFloat(await code.evaluate((element) => getComputedStyle(element).fontSize)) < 14);
    assert.equal(await draftSource(), '```js\n\tconst n = 1;');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.insertText('after');
    assert.equal(await draftSource(), '```js\n\tconst n = 1;\n```\nafter');
    assert.doesNotMatch(await draft.innerText(), /```/);
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('```js\nconst n = 1;\n```');
    await page.keyboard.press('ArrowDown');
    await page.keyboard.insertText('after');
    assert.equal(await draftSource(), '```js\nconst n = 1;\n```\nafter');
    assert.doesNotMatch(await draft.innerText(), /```/);
    await header.click();
    assert.equal(await header.innerText(), '```js');
    await page.keyboard.press('Control+A');
    await page.keyboard.insertText('Keep this draft');
    // Every composer control keeps a usable size on a phone, also while a limit warning shows.
    for (const width of [390, 320]) {
        await page.setViewportSize({ width, height: 720 });
        await usageButton.filter({ hasText: 'Weekly limit 84%' }).waitFor();
        const controls = [byButton(addLabel), byButton('Select model and reasoning effort'), page.getByRole('button', { name: /^Ask first/ }), usageButton, byButton('Send')];
        const boxes = await Promise.all(controls.map((control) => control.boundingBox()));
        if (!boxes.every((box, index) => box && box.width >= 36 && box.x >= 0 && box.x + box.width <= width
            && (index === 0 || box.x >= boxes[index - 1].x + boxes[index - 1].width - 1))) {
            appBugs.push(`${width}px composer row squeezed or overlapping (widths add, model, permission, usage, send): ${boxes.map((box) => box && Math.round(box.width))}`);
        }
    }
    // The menu steps run at 390px so that they do not depend on the 320px layout.
    await page.setViewportSize({ width: 390, height: 844 });
    await usageButton.click();
    await meter('5-hour limit').waitFor();
    await page.keyboard.press('Escape');
    await chooseChatOption('Agent tasks');
    await popup.getByText('No active tasks.', { exact: true }).waitFor();
    await popup.getByRole('button', { name: 'Close', exact: true }).click();
    await openAddMenu();
    await addMenu.getByRole('menuitemradio', { name: 'Full', exact: true, checked: true }).waitFor();
    await addMenu.getByRole('menuitem', { name: 'Review changes', exact: true }).waitFor();
    await addMenu.getByRole('menuitem', { name: 'Audit project', exact: true }).waitFor();
    await addMenu.getByRole('menuitemradio', { name: 'Lite', exact: true }).click();
    await addMenu.waitFor({ state: 'hidden' });
    for (let attempt = 0; attempt < 50 && outbound.length < 2; attempt += 1) await delay(100);
    assert.equal(outbound.at(-1)?.content, '/ponytail:ponytail lite');
    assert.equal(outbound.at(-1)?.sessionId, sessions.claude);
    assert.equal(await draft.innerText(), 'Keep this draft');
    await page.setViewportSize(desktopViewport);
    await expectPonytailLevel('Lite');
    // A reload right after typing, before the save debounce, keeps the draft.
    await draft.click();
    await page.keyboard.press('End');
    await page.keyboard.insertText(' now');
    await page.reload();
    await page.waitForFunction(() => document.querySelector('form .cm-content')?.innerText === 'Keep this draft now');
    await rm(claudeMode);
    await expectPonytailLevel('Off');

    // A chat that waits on the user is flagged everywhere and one tap away.
    const sendWaiting = (waiting) => chatSocket.send(JSON.stringify({ kind: 'waiting_sessions_changed', waiting }));
    const waitingHeader = page.getByTestId('needs-you-header');
    sendWaiting([{ sessionId: sessions.codex, kind: 'approval', since: Date.now(), label: 'Bash' }]);
    await waitingHeader.waitFor();
    await page.getByTestId('recent-chats').getByText('Needs you', { exact: true }).waitFor();
    await byButton('Hide sidebar').click();
    await page.getByTestId('needs-you-rail').filter({ hasText: '1' }).waitFor();
    await byButton('Show sidebar').click();
    // Recent chats collapse, stay collapsed after a reload, and the heading still flags the waiting chat.
    const recentChats = page.getByTestId('recent-chats');
    const recentHeading = recentChats.getByRole('button', { name: /^Recent chats/ });
    const collapseSaved = page.waitForResponse((response) =>
        response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/user/preferences');
    await recentHeading.click();
    assert.ok((await collapseSaved).ok());
    await recentHeading.getByTestId('needs-you').waitFor();
    assert.equal(await page.getByTestId('recent-chats-list').count(), 0);
    await page.reload();
    await recentHeading.waitFor();
    assert.equal(await recentHeading.getAttribute('aria-expanded'), 'false');
    await recentHeading.click();
    await page.getByTestId('recent-chats-list').getByRole('link').first().waitFor();
    sendWaiting([{ sessionId: sessions.codex, kind: 'approval', since: Date.now(), label: 'Bash' }]);
    await waitingHeader.click();
    await page.waitForURL(origin + '/session/' + sessions.codex);
    sendWaiting([]);
    await page.getByTestId('needs-you').first().waitFor({ state: 'detached' });
    assert.equal(await waitingHeader.count(), 0);

    chatSocket.send(JSON.stringify({
        kind: 'notification', id: 'done', event: 'responseReady', title: 'Claude chat finished', body: 'Response ready',
        sessionId: sessions.claude, provider: 'claude', toast: true, sound: false, createdAt: new Date().toISOString(),
    }));
    await page.getByRole('button', { name: /^Claude chat finished/ }).click();
    await page.waitForURL(origin + '/session/' + sessions.claude);
    console.log('Chromium verified the waiting badge and the notification toast.');
    console.log('Chat panel verified in Chromium for both providers, including task isolation and native command routing.');

    const largeFolder = path.join(project, 'src', 'large');
    await mkdir(largeFolder);
    for (let start = 0; start < 10_000; start += 100) {
        await Promise.all(Array.from({ length: 100 }, (_, offset) => writeFile(path.join(largeFolder, `file-${start + offset}`), '')));
    }
    const listings = [];
    page.on('request', (request) => {
        const url = new URL(request.url());
        if (/^\/api\/file-tree\/projects\/[^/]+\/files$/.test(url.pathname)) {
            listings.push(url.searchParams.get('directory'));
        }
    });
    await page.getByRole('tab', { name: 'Files', exact: true }).click();
    const folder = page.getByRole('button', { name: 'src', exact: true });
    await folder.waitFor();
    assert.equal(await page.getByRole('button', { name: 'main.ts', exact: true }).count(), 0);
    await folder.press('Enter');
    await page.getByRole('button', { name: 'main.ts', exact: true }).waitFor();
    await page.getByRole('button', { name: '.hidden', exact: true }).waitFor();
    await page.getByRole('button', { name: 'local.txt', exact: true }).waitFor();
    assert.deepEqual(listings, ['.', path.join(project, 'src')]);
    await page.getByRole('button', { name: 'large', exact: true }).waitFor();
    await page.getByRole('button', { name: 'test.php', exact: true }).click();
    await page.locator('.cm-line span[class]').filter({ hasText: /^echo$/ }).waitFor();
    await page.keyboard.press('Escape');
    assert.equal(await page.getByRole('link', { name: 'Open Code Editor' }).count(), 0);
    assert.equal(await page.getByRole('tab', { name: 'Files', exact: true }).count(), 1);

    const browseEndpoint = '/api/file-tree/browse-filesystem';
    assert.equal((await fetch(origin + browseEndpoint)).status, 401);
    for (const directory of ['/', '/etc', '/var/www', project]) {
        const response = await fetch(origin + browseEndpoint + '?path=' + encodeURIComponent(directory), {
            headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(response.status, 200, directory);
        assert.equal((await response.json()).path, directory);
    }

    const existing = path.join(fixture, 'existing-project');
    const created = path.join(fixture, 'new-project');
    const ordinaryFile = path.join(fixture, 'ordinary-file');
    await mkdir(existing);
    await writeFile(path.join(existing, 'original.txt'), 'keep the original contents');
    await writeFile(ordinaryFile, 'not a directory');

    for (const [directory, outcome] of [[existing, 'opened'], [existing, 'opened'], [project, 'opened'], [created, 'created']]) {
        await byButton('Add project').click();
        await page.getByPlaceholder('/path/to/project/workspace').fill(directory);
        await page.getByRole('button', { name: 'Next', exact: true }).click();
        const submit = page.getByRole('button', { name: 'Open or Create Project', exact: true });
        const reply = page.waitForResponse((response) =>
            response.url().endsWith('/api/projects/create-project') && response.request().method() === 'POST');
        await submit.click();
        const response = await reply;
        assert.equal(response.status(), 200);
        const data = await response.json();
        assert.equal(data.outcome, outcome);
        assert.equal(data.project.fullPath, directory);
        if (directory === project) {
            assert.equal(data.project.projectId, registered.project.projectId);
            assert.equal(data.project.displayName, 'Chat Panel Test');
        }
        await submit.waitFor({ state: 'hidden' });
    }
    assert.equal(await readFile(path.join(existing, 'original.txt'), 'utf8'), 'keep the original contents');
    assert.ok((await stat(created)).isDirectory());

    const fileResponse = await fetch(origin + '/api/projects/create-project', {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: ordinaryFile, openExisting: true }),
    });
    assert.equal(fileResponse.status, 400);
    assert.equal(await readFile(ordinaryFile, 'utf8'), 'not a directory');
    console.log('Project wizard verified in Chromium, including host browsing, opening existing projects, and creating a missing folder.');

    const markdownSession = await post('/api/providers/sessions', {
        provider: 'codex', projectPath: project, initialMessage: 'Markdown editor smoke test',
    }, token);
    await page.goto(origin + '/session/' + markdownSession.data.sessionId);
    await page.getByRole('tab', { name: 'Chat', exact: true }).click();
    const markdownDraft = page.locator('form .cm-content[contenteditable=true]:visible').first();
    await markdownDraft.click();
    const markdown = '# Heading\n\n```js\nconst n = 1;\n```\n\n> Quoted note\n\n7. Example\n8. Continued';
    await page.keyboard.insertText('# Heading');
    await markdownDraft.press('Shift+Enter');
    await markdownDraft.press('Shift+Enter');
    await page.keyboard.insertText(markdown.slice('# Heading\n\n'.length, -'\n8. Continued'.length));
    await markdownDraft.press('Shift+Enter');
    await page.keyboard.insertText('Continued');
    await markdownDraft.locator('.cm-composer-code').filter({ hasText: 'const n = 1;' }).waitFor();
    await markdownDraft.press('Enter');
    for (let attempt = 0; attempt < 50 && outbound.at(-1)?.sessionId !== markdownSession.data.sessionId; attempt += 1) await delay(100);
    assert.equal(outbound.at(-1)?.sessionId, markdownSession.data.sessionId);
    assert.equal(outbound.at(-1)?.content, markdown);
    const sentList = pane.locator('ol').filter({ hasText: 'Continued' });
    await sentList.waitFor();
    assert.equal(await sentList.evaluate((list) => list.start), 7);
    console.log('Chromium verified the composer shortcuts, the original Markdown payload, and the rendered list start.');

    // Each code and quote block copies only its own text.
    await page.evaluate(() => {
        window.copied = [];
        navigator.clipboard.writeText = async (text) => { window.copied.push(text); };
    });
    const sentCode = page.locator('div.group\\/copy').filter({ hasText: 'const n = 1;' }).last();
    await sentCode.getByRole('button', { name: 'Copy code' }).click();
    await sentCode.getByRole('button', { name: 'Copied' }).waitFor();
    const sentQuote = page.locator('div.group\\/copy').filter({ has: page.locator('blockquote') }).last();
    await sentQuote.getByRole('button', { name: 'Copy', exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.copied), ['const n = 1;', 'Quoted note']);
    console.log('Chromium verified the per-block copy buttons on code and quote blocks.');

    const schedulingTime = new Date();
    await page.clock.setFixedTime(schedulingTime);
    const outboundBeforeScheduling = outbound.length;
    const newChat = byButton('New chat').first();
    const nextSchedule = () => page.waitForResponse((response) =>
        new URL(response.url()).pathname === '/api/scheduled-messages' && response.request().method() === 'POST');
    const scheduleInFifteen = () => addMenu.getByRole('menuitem', { name: /In 15 minutes/ }).click();
    const cancelScheduled = page.getByRole('button', { name: 'Cancel scheduled message', exact: true });
    const scheduledCard = (text) => cancelScheduled.locator('..').filter({ hasText: text });
    // An empty editor shows its placeholder, so read the source.
    const draftText = () => page.locator('form textarea[aria-hidden="true"]').inputValue();
    const startScheduling = async (text) => {
        await newChat.click();
        await page.waitForURL(origin + '/');
        await markdownDraft.fill(text);
        await chooseAdd(/^Send later/);
    };
    const confirmScheduled = async (response, text, when) => {
        assert.equal(response.status(), 201);
        const { data } = await response.json();
        assert.equal(data.content, text);
        assert.equal(data.scheduledFor, when);
        assert.equal(data.status, 'pending');
        await page.waitForURL(origin + '/session/' + data.sessionId);
        await scheduledCard(text).waitFor();
        await addMenu.waitFor({ state: 'hidden' });
        assert.equal((await draftText()).trim(), '', 'The saved draft should clear from the composer.');
        return data;
    };
    const dueInFifteen = new Date(schedulingTime.getTime() + 15 * 60_000).toISOString();
    const firstScheduledDraft = 'Schedule the first message';
    await startScheduling(firstScheduledDraft);
    const firstSchedule = nextSchedule();
    await scheduleInFifteen();
    const firstScheduled = await confirmScheduled(await firstSchedule, firstScheduledDraft, dueInFifteen);
    await page.waitForFunction((id) =>
        document.querySelector('[data-testid="recent-chats-list"] a')?.getAttribute('href') === '/session/' + id,
    firstScheduled.sessionId);
    await page.reload();
    await scheduledCard(firstScheduledDraft).waitFor();
    await markdownDraft.fill('Unsent composer draft');
    const scheduledEditButton = scheduledCard(firstScheduledDraft)
        .getByRole('button', { name: 'Edit scheduled message', exact: true });
    await scheduledEditButton.locator('svg.lucide-pencil').waitFor();
    const openScheduledEditor = () => scheduledEditButton.click();
    const scheduledEditor = page.getByRole('dialog', { name: 'Edit scheduled message', exact: true });
    const scheduledTextInput = scheduledEditor.getByLabel('Message', { exact: true });
    const scheduledTimeInput = scheduledEditor.getByLabel('Send at', { exact: true });
    const saveScheduledEdit = () => scheduledEditor.getByRole('button', { name: 'Save', exact: true }).click();
    await openScheduledEditor();
    assert.equal(await scheduledTextInput.inputValue(), firstScheduledDraft);
    assert.equal(await scheduledTimeInput.inputValue(), dueInFifteen.slice(0, 16));
    await scheduledTextInput.fill('Discard this edit');
    await scheduledEditor.getByRole('button', { name: 'Cancel', exact: true }).click();
    await scheduledEditor.waitFor({ state: 'hidden' });
    await openScheduledEditor();
    assert.equal(await scheduledTextInput.inputValue(), firstScheduledDraft);

    const editedText = 'The first message, edited';
    const editedTime = new Date(schedulingTime.getTime() + 30 * 60_000).toISOString().slice(0, 16);
    const editEndpoint = origin + '/api/scheduled-messages/' + firstScheduled.id;
    await scheduledTextInput.fill(editedText);
    await scheduledTimeInput.fill(editedTime);
    await page.route(editEndpoint, (route) => route.request().method() === 'PATCH'
        ? route.fulfill({ status: 503, json: { success: false, error: 'Temporary edit failure' } })
        : route.fallback());
    await saveScheduledEdit();
    await scheduledEditor.getByRole('alert').filter({ hasText: 'Temporary edit failure' }).waitFor();
    assert.equal(await scheduledTextInput.inputValue(), editedText);
    assert.equal(await scheduledTimeInput.inputValue(), editedTime);
    await page.unroute(editEndpoint);

    const editResponse = page.waitForResponse((response) =>
        response.url() === editEndpoint && response.request().method() === 'PATCH');
    await saveScheduledEdit();
    const reply = await editResponse;
    assert.equal(reply.status(), 200);
    const { data: edited } = await reply.json();
    assert.deepEqual(edited, {
        ...firstScheduled, content: editedText, scheduledFor: new Date(editedTime + 'Z').toISOString(),
    });
    await scheduledEditor.waitFor({ state: 'hidden' });
    await scheduledCard(editedText).waitFor();
    assert.equal(await markdownDraft.textContent(), 'Unsent composer draft');
    await page.reload();
    await scheduledCard(editedText).waitFor();
    await cancelScheduled.click();
    await scheduledCard(editedText).waitFor({ state: 'hidden' });

    const scheduleEndpoint = origin + '/api/scheduled-messages';
    await page.route(scheduleEndpoint, (route) => route.request().method() === 'POST'
        ? route.fulfill({ status: 503 }) : route.fallback());
    const retryDraft = 'Keep this draft when scheduling fails';
    await startScheduling(retryDraft);
    const failedSchedule = nextSchedule();
    await scheduleInFifteen();
    const failure = await failedSchedule;
    assert.equal(failure.status(), 503);
    const { sessionId: retrySessionId } = failure.request().postDataJSON();
    assert.notEqual(retrySessionId, firstScheduled.sessionId);
    await page.waitForURL(origin + '/session/' + retrySessionId);
    await addMenu.getByRole('alert').filter({ hasText: 'Could not schedule this message' }).waitFor();
    await page.waitForFunction((text) => document.querySelector('form .cm-content')?.textContent === text, retryDraft);
    await page.unroute(scheduleEndpoint);
    const pickedTime = new Date(schedulingTime.getTime() + 60 * 60_000).toISOString().slice(0, 16);
    await addMenu.getByLabel('Or pick a time').fill(pickedTime);
    const retrySchedule = nextSchedule();
    await addMenu.getByRole('button', { name: 'Schedule', exact: true }).click();
    const retried = await confirmScheduled(await retrySchedule, retryDraft, new Date(pickedTime + 'Z').toISOString());
    assert.equal(retried.sessionId, retrySessionId);
    assert.equal(outbound.length, outboundBeforeScheduling);
    console.log('Chromium verified scheduling a first message, editing its text and time, retrying failed saves, and reloading and cancelling it.');

    await newChat.click();
    await page.waitForURL(origin + '/');
    const freshDraft = 'Keep this draft when Ponytail starts a new chat';
    await markdownDraft.fill(freshDraft);
    const newPonytailSession = page.waitForURL(/\/session\//);
    await chooseAdd('Lite', 'menuitemradio');
    await newPonytailSession;
    await page.waitForFunction((text) => document.querySelector('form .cm-content')?.textContent === text, freshDraft);
    for (let attempt = 0; attempt < 50 && outbound.length === outboundBeforeScheduling; attempt += 1) await delay(100);
    assert.match(outbound.at(-1)?.content, /ponytail.*lite$/);
    assert.equal(new URL(page.url()).pathname, '/session/' + outbound.at(-1)?.sessionId);

    await page.setViewportSize({ width: desktopViewport.width, height: 1200 });
    const otherProject = path.join(home, 'another-project');
    await mkdir(otherProject);
    await post('/api/projects/create-project', { path: otherProject, customName: 'Second Project' }, token);
    await page.reload();
    const rows = page.getByTestId('project-row');
    const firstRow = rows.filter({ hasText: 'Chat Panel Test' });
    const secondRow = rows.filter({ hasText: 'Second Project' });
    await secondRow.waitFor();
    // Projects created by the wizard above are listed too; only the relative order of these two matters.
    const order = async () => (await rows.allInnerTexts()).map((text) => /Chat Panel Test|Second Project/.exec(text)?.[0]).filter(Boolean);
    assert.deepEqual(await order(), ['Chat Panel Test', 'Second Project']);
    const orderSaved = () => page.waitForResponse((response) =>
        response.request().method() === 'PATCH' && new URL(response.url()).pathname === '/api/user/preferences');
    const savedDrop = orderSaved();
    await secondRow.hover();
    await page.mouse.down();
    await firstRow.hover();
    // Chromium can require a second move over the drop target to issue dragover.
    await firstRow.hover({ position: { x: 8, y: 8 } });
    await page.mouse.up();
    assert.ok((await savedDrop).ok());
    assert.deepEqual(await order(), ['Second Project', 'Chat Panel Test']);
    await page.reload();
    await secondRow.waitFor();
    assert.deepEqual(await order(), ['Second Project', 'Chat Panel Test']);
    const savedMove = orderSaved();
    await secondRow.hover();
    await byButton('Options for Second Project').click();
    await page.getByRole('menuitem', { name: 'Move down', exact: true }).click();
    assert.ok((await savedMove).ok());
    await page.waitForFunction(() => {
        const names = Array.from(document.querySelectorAll('[data-testid="project-row"]'), (row) => row.textContent);
        return names.findIndex((name) => name.includes('Chat Panel Test')) < names.findIndex((name) => name.includes('Second Project'));
    });
    // The initial is the pin button: shown on hover, kept while pinned, and gone after a click elsewhere on the row.
    const pin = byButton('Pin Second Project');
    const pinShows = async (visible) => {
        await page.waitForFunction(([button, opacity]) => getComputedStyle(button).opacity === opacity,
            [await pin.elementHandle(), visible ? '1' : '0']);
    };
    const leaveRow = () => page.mouse.move(desktopViewport.width - 200, 600);
    await secondRow.click();
    // Opening it closed the project above, which moved the row away from the mouse.
    await secondRow.hover();
    await pinShows(true);
    await leaveRow();
    await pinShows(false);
    const expandedBefore = await secondRow.getAttribute('aria-expanded');
    await pin.click();
    await leaveRow();
    await pinShows(true);
    assert.deepEqual(await order(), ['Second Project', 'Chat Panel Test']);
    assert.equal(await secondRow.getAttribute('aria-expanded'), expandedBefore);
    await page.reload();
    await secondRow.waitFor();
    assert.equal(await pin.getAttribute('aria-pressed'), 'true');
    assert.deepEqual(await order(), ['Second Project', 'Chat Panel Test']);
    await pin.click();
    await leaveRow();
    await pinShows(false);
    assert.deepEqual(await order(), ['Chat Panel Test', 'Second Project']);
    console.log('Chromium verified Ponytail draft preservation and persistent project reordering by drag and menu.');

    const questionSession = (await post('/api/providers/sessions', {
        provider: 'codex', projectPath: project, initialMessage: 'Async question fixture',
    }, token)).data.sessionId;
    const rollout = path.join(home, 'async-question.jsonl');
    const questionRows = [
        { type: 'event_msg', payload: { type: 'task_started', turn_id: 'question-turn' } },
    ];
    const writeQuestionRollout = () => writeFile(rollout, questionRows.map((row) => JSON.stringify({
        timestamp: new Date().toISOString(), ...row,
    })).join('\n') + '\n');
    await writeQuestionRollout();
    const questionDatabase = new DatabaseSync(path.join(home, 'auth.db'));
    questionDatabase.exec('PRAGMA busy_timeout = 5000');
    questionDatabase.prepare('UPDATE sessions SET provider_session_id = ?, jsonl_path = ? WHERE session_id = ?')
        .run(randomUUID(), rollout, questionSession);
    questionDatabase.close();
    let answerFrame;
    await page.route('**/api/user/drafts/queued-message', async (route) => {
        if (route.request().method() !== 'POST') return route.fallback();
        answerFrame = route.request().postDataJSON();
        await route.fulfill({ json: { queuedMessage: answerFrame.queuedMessage, appended: false } });
    });
    await page.goto(origin + '/session/' + questionSession);
    await markdownDraft.fill('Keep my current draft');
    questionRows.push({ type: 'event_msg', payload: { type: 'item_completed', item: {
        type: 'AgentMessage', delivery: 'async', id: 'question-fixture',
        questions: [
            { title: 'Which fixture region?', options: ['Europe', 'Asia'] },
            { title: 'Which fixture season?', options: ['Summer', 'Winter'] },
        ],
    } } });
    questionRows.push({ type: 'event_msg', payload: { type: 'item_completed', item: {
        type: 'AgentMessage', delivery: 'async', id: 'second-question-fixture',
        questions: [{ title: 'Which fixture language?', options: ['English', 'Persian'] }],
    } } });
    for (let i = 0; i < 30; i += 1) {
        if (i === 25) questionRows.push({ type: 'event_msg', payload: {
            type: 'user_message', message: 'Carry on with the independent work',
        } });
        questionRows.push({ type: 'response_item', payload: {
            type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `Work continued ${i}` }],
        } });
    }
    await writeQuestionRollout();
    const latestQuestionHistory = await fetch(origin + `/api/providers/sessions/${questionSession}/messages?limit=20`, {
        headers: { Authorization: 'Bearer ' + token },
    });
    assert.ok(latestQuestionHistory.ok);
    const { data: questionHistory } = await latestQuestionHistory.json();
    assert.ok(!questionHistory.messages.some(({ toolId }) => toolId === 'question-fixture'));
    assert.equal(questionHistory.pendingCodexQuestions[0].toolId, 'question-fixture');
    await page.reload();
    const answerChoice = page.getByRole('radio', { name: /Europe/ });
    await answerChoice.waitFor();
    assert.equal(await pane.getByText('Skipped', { exact: true }).count(), 0);
    assert.equal(await page.getByTestId('question-card').count(), 1);
    await answerChoice.click();
    await page.getByRole('button', { name: /^Next/ }).click();
    await page.getByRole('radio', { name: /Summer/ }).click();
    await page.getByRole('button', { name: /^Next/ }).click();
    await page.getByRole('radio', { name: /Persian/ }).click();
    const queuedAnswer = page.waitForRequest((request) => request.method() === 'POST'
        && request.url().endsWith('/api/user/drafts/queued-message'));
    await page.getByRole('button', { name: /^Submit/ }).click();
    await queuedAnswer;
    await answerChoice.waitFor({ state: 'hidden' });
    assert.equal(answerFrame.scope, questionSession);
    const answerContent = answerFrame.queuedMessage.content;
    assert.deepEqual(JSON.parse(answerContent.split('\n')[1]), [{
        questionItemId: JSON.stringify(['request_user_input_async', 'question-fixture', 0]),
        question: 'Which fixture region?',
        answer: 'Europe',
    }, {
        questionItemId: JSON.stringify(['request_user_input_async', 'question-fixture', 1]),
        question: 'Which fixture season?',
        answer: 'Summer',
    }, {
        questionItemId: JSON.stringify(['request_user_input_async', 'second-question-fixture', 0]),
        question: 'Which fixture language?',
        answer: 'Persian',
    }]);
    assert.equal(await markdownDraft.textContent(), 'Keep my current draft');
    questionRows.push({ type: 'event_msg', payload: {
        type: 'user_message', message: answerContent,
    } });
    await writeQuestionRollout();
    await page.reload();
    await pane.getByText('Europe', { exact: true }).first().waitFor();
    await pane.getByText('Summer', { exact: true }).first().waitFor();
    await pane.getByText('Persian', { exact: true }).first().waitFor();
    assert.equal(await answerChoice.count(), 0);

    const questionEvent = (event) => chatSocket.send(JSON.stringify({
        sessionId: questionSession, provider: 'codex', timestamp: new Date().toISOString(), ...event,
    }));
    questionEvent({ kind: 'status', text: 'Working', canInterrupt: true });
    questionEvent({
        kind: 'tool_use', id: 'live-question', toolId: 'live-question', toolName: 'AskUserQuestion', status: 'completed',
        toolInput: { itemId: 'live-question', questions: [{ question: 'Name the region', options: [], index: 0 }] },
    });
    await page.getByRole('radio', { name: /Other/ }).click();
    await page.getByPlaceholder(/answer/i).fill('Pacific');
    await page.getByRole('button', { name: /^Submit/ }).click();
    for (let attempt = 0; !asyncQuestionSteer && attempt < 30; attempt += 1) await delay(100);
    assert.equal(asyncQuestionSteer?.sessionId, questionSession);
    assert.equal(JSON.parse(asyncQuestionSteer.content.split('\n')[1])[0].answer, 'Pacific');
    questionEvent({ kind: 'text', role: 'user', id: asyncQuestionSteer.messageId, content: asyncQuestionSteer.content });
    await pane.getByText('Pacific', { exact: true }).first().waitFor();
    assert.equal(await markdownDraft.textContent(), 'Keep my current draft');
    console.log('Chromium verified Codex async question recovery, choice and typed replies, and draft preservation.');

    const picker = page.waitForEvent('filechooser');
    await chooseAdd('Attach files');
    const chooser = await picker;
    assert.ok(chooser.isMultiple());
    const names = ['first.txt', 'second.txt'];
    await chooser.setFiles(names.map(name => ({ name, mimeType: 'text/plain', buffer: Buffer.from(name) })));
    for (const name of names) await page.getByText(name, { exact: true }).waitFor();

    // A copied picture attaches with the paste shortcut and from the + menu.
    await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
    const copyToClipboard = (type) => page.evaluate(async (type) => {
        const canvas = document.createElement('canvas');
        const blob = type === 'image/png' ? await new Promise((resolve) => canvas.toBlob(resolve, type)) : new Blob(['text'], { type });
        await navigator.clipboard.write([new ClipboardItem({ [type]: blob })]);
    }, type);
    const pastedImages = page.getByRole('img', { name: 'image.png', exact: true });
    await copyToClipboard('image/png');
    await markdownDraft.click();
    await page.keyboard.press('Control+v');
    await pastedImages.waitFor();
    await chooseAdd('Paste image');
    await pastedImages.nth(1).waitFor();
    await copyToClipboard('text/plain');
    await chooseAdd('Paste image');
    await page.getByRole('alert').filter({ hasText: 'The clipboard has no image' }).waitFor();
    assert.equal(await pastedImages.count(), 2);
    assert.equal(await markdownDraft.textContent(), 'Keep my current draft');
    console.log('Chromium verified pasting pictures into the composer.');

    // A newly deployed build is announced in the open page.
    await page.route(origin + '/', (route) => route.request().resourceType() === 'document' ? route.fallback()
        : route.fulfill({ contentType: 'text/html', body: '<script type="module" crossorigin src="/assets/index-next.js"></script>' }));
    await page.route(origin + '/health', (route) => route.fulfill({ json: { status: 'ok', version: '9.9.9' } }));
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await page.getByRole('status').filter({ hasText: 'DevNow 9.9.9 is available' }).waitFor();
    await page.getByRole('button', { name: 'Later' }).click();
    await page.getByText('DevNow 9.9.9 is available').waitFor({ state: 'detached' });
    console.log('Chromium verified the new-version notice.');
    await page.unrouteAll();

    // On a phone the header hides the project name, so a new chat in a project past the
    // first eight quick picks still has to name it there.
    for (let index = 1; index <= 9; index += 1) {
        const dir = path.join(home, `extra-${index}`);
        await mkdir(dir);
        await post('/api/projects/create-project', { path: dir, customName: `Extra ${index}` }, token);
    }
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto(origin + '/');
    const quickPicks = page.getByRole('group', { name: 'Project' }).getByRole('button');
    const newChatFromSidebar = async (project) => {
        await byButton('Open menu').click();
        await page.getByRole('navigation', { name: 'Chats and projects' }).waitFor();
        const options = byButton(`Options for ${project}`);
        // A tap that has to scroll the list first lands before the scroll settles, like no finger does.
        await options.scrollIntoViewIfNeeded();
        await page.waitForTimeout(500);
        await options.click();
        await page.getByRole('menuitem', { name: 'New chat', exact: true }).click();
    };
    await newChatFromSidebar('Chat Panel Test');
    await quickPicks.first().waitFor();
    assert.equal(await quickPicks.count(), 8);
    // Each pick's text starts with its letter tile.
    const picked = await quickPicks.allTextContents();
    const missing = Array.from({ length: 9 }, (_, index) => `Extra ${index + 1}`)
        .find((name) => !picked.some((text) => text.endsWith(name)));
    assert.ok(missing, picked.join(', '));
    await newChatFromSidebar(missing);
    await quickPicks.filter({ hasText: missing }).and(page.locator('[aria-pressed="true"]')).waitFor({ timeout: 5000 });
    assert.equal(await quickPicks.count(), 8);
    console.log('Chromium verified that a new chat on a phone names a project beyond the quick picks.');
    assert.deepEqual(foreignRequests, []);
    assert.deepEqual(appBugs, []);

} finally {
    await browser?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = new Promise((resolve) => child.once('exit', resolve));
        process.kill(-child.pid, 'SIGTERM');
        await stopped;
    }
    if (child) try { process.kill(-child.pid, 'SIGKILL'); } catch {}
    await rm(fixture, { recursive: true, force: true, maxRetries: 5 });
}
