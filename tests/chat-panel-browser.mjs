import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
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
    execFileSync(process.execPath, [path.join(local, 'install-ponytail.mjs')], { env: { PATH: process.env.PATH, HOME: home } });
    execFileSync(process.execPath, [path.join(local, 'install-ponytail.mjs')], { env: { PATH: process.env.PATH, HOME: home } });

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
    await page.addInitScript((value) => localStorage.setItem('auth-token', value), token);
    await page.addInitScript(() => localStorage.setItem('CLOUDCLI_GITHUB_STARS', JSON.stringify({ count: 9000, timestamp: Date.now() })));
    await page.route('https://api.github.com/repos/alijvhr/DevNow', (route) => route.fulfill({
        headers: { 'Access-Control-Allow-Origin': '*' },
        json: { stargazers_count: 7 },
    }));
    const outbound = [];
    // Keep the real socket connection for status/replay while intercepting turns before any inference.
    await page.routeWebSocket(/\/ws\?/, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage(async (message) => {
            const frame = JSON.parse(String(message));
            if (frame.type === 'chat.send' || frame.type === 'chat.edit-send') {
                outbound.push(frame);
                if (frame.content === '/ponytail:ponytail lite') await writeFile(claudeMode, 'lite');
            } else server.send(message);
        });
    });

    let claudeUsageRequests = 0;
    await page.route('**/api/plugins/codex-usage/rpc/rate-limits', (route) => route.fulfill({ json: {
        limits: [{ id: 'codex', windows: [
            { windowDurationMins: 300, usedPercent: 25, resetsAt: '2026-12-03T01:00:00Z' },
            { windowDurationMins: 10080, usedPercent: 60, resetsAt: '2026-12-08T12:00:00Z' },
        ] }],
    } }));
    await page.route('**/api/plugins/claude-usage/rpc/live', (route) => {
        claudeUsageRequests += 1;
        return route.fulfill({ json: {
            limits: [{ kind: 'session', percent: 35 }, { kind: 'weekly_all', percent: 70 }],
        } });
    });
    await page.route(`**/api/providers/sessions/${sessions.codex}/messages**`, (route) => {
        const complete = !new URL(route.request().url()).searchParams.has('limit');
        const recent = {
            id: 'tool-message', kind: 'tool_use', role: 'assistant', provider: 'codex',
            timestamp: '2026-12-02T20:00:00Z', sessionId: sessions.codex, toolId: 'child-tool', toolName: 'spawn_agent',
            subagent: { id: 'child-test', name: 'Test migration agent', status: 'completed' },
            subagentTools: [{ kind: 'text', content: 'Verified migration path' }],
        };
        const older = {
            ...recent, id: 'old-message', toolId: 'old-tool', timestamp: '2026-12-02T19:00:00Z',
            subagent: { id: 'old-agent', name: 'Earlier research agent', status: 'completed' },
            subagentTools: [],
        };
        return route.fulfill({ json: {
            success: true,
            data: { total: 2, hasMore: !complete, messages: complete ? [older, recent] : [recent] },
        } });
    });
    await page.route(`**/api/providers/sessions/${sessions.claude}/provider-id`, (route) => route.fulfill({ json: {
        success: true, data: { sessionId: 'native-test-claude' },
    } }));
    await page.route('**/api/plugins/agent-monitor/rpc/status?finished=1', (route) => route.fulfill({ json: {
        supported: true, processes: [
            { pid: 100, sessionId: 'native-test-claude', agents: [], shells: [{ pid: 300, command: 'Run test suite' }] },
            { pid: 101, sessionId: 'other-session', agents: [{ id: 'other-agent', description: 'Wrong session agent' }], shells: [] },
        ],
    } }));

    await page.goto(origin + '/session/' + sessions.codex);
    await page.getByRole('button', { name: 'ultra', pressed: true, exact: true }).waitFor();
    const codexFive = page.getByRole('progressbar', { name: 'Codex 5h usage' });
    await codexFive.waitFor({ timeout: 20_000 });
    assert.equal(await codexFive.getAttribute('aria-valuenow'), '25');
    const weekly = page.getByRole('progressbar', { name: 'Codex Weekly usage' });
    assert.equal(await weekly.getAttribute('aria-valuenow'), '60');
    assert.match(await weekly.getAttribute('aria-valuetext'), /Resets Tuesday/);
    await page.locator('time').filter({ hasText: /Resets Tuesday/ }).waitFor();
    const star = page.getByRole('link', { name: 'Star 7', exact: true });
    await star.waitFor();
    assert.equal(await star.getAttribute('href'), 'https://github.com/alijvhr/DevNow');
    await page.getByRole('heading', { name: 'DevNow', exact: true }).waitFor();

    await page.getByRole('button', { name: 'Open settings panel', exact: true }).click();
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
    const preferencesKey = `project-model:${registered.project.projectId}:codex`;
    const modelSettings = await fetch(origin + '/api/providers/codex/models', {
        headers: { Authorization: `Bearer ${token}` },
    }).then((response) => response.json());
    const model = modelSettings.data.models.OPTIONS.find((item) => item.effort?.values?.length);
    const projectModel = page.getByRole('combobox', { name: 'Model for codex', exact: true });
    assert.equal(await projectModel.inputValue(), '');
    await projectModel.selectOption(model.value);
    const effort = model.effort.values.find(({ value }) => value !== 'default').value;
    const waitForPreference = (value) => page.waitForResponse((response) =>
        response.url().endsWith('/api/user/preferences') && response.request().method() === 'PATCH'
        && JSON.stringify(response.request().postDataJSON()[preferencesKey]) === JSON.stringify(value));
    const saved = waitForPreference({ model: model.value, effort });
    await page.getByRole('combobox', { name: 'Reasoning effort', exact: true }).selectOption(effort);
    assert.deepEqual((await (await saved).json()).preferences[preferencesKey], { model: model.value, effort });
    const cleared = waitForPreference(null);
    await projectModel.selectOption('');
    assert.equal((await (await cleared).json()).preferences[preferencesKey], null);
    await page.keyboard.press('Escape');
    console.log('DevNow branding, repository stars, usage weekday, themes, and project model settings verified in Chromium.');

    await page.getByRole('button', { name: 'Agent tasks' }).click();
    const popup = page.getByRole('dialog', { name: 'Subagents and background tasks' });
    await popup.getByText('Test migration agent', { exact: true }).click();
    await popup.getByText('Verified migration path', { exact: false }).waitFor();
    await popup.getByRole('button', { name: 'Load older tasks', exact: true }).click();
    await popup.getByText('Earlier research agent', { exact: true }).waitFor();
    await popup.getByRole('button', { name: 'Close', exact: true }).click();
    assert.equal(await popup.count(), 0);
    await page.getByRole('button', { name: 'Audit', exact: true }).click();
    for (let attempt = 0; attempt < 50 && !outbound.length; attempt += 1) await delay(100);
    assert.deepEqual(outbound.map(({ sessionId, content }) => ({ sessionId, content })), [
        { sessionId: sessions.codex, content: '$ponytail-audit' },
    ]);

    await page.goto(origin + '/session/' + sessions.claude);
    await page.getByRole('button', { name: 'full', pressed: true, exact: true }).waitFor();
    await page.getByRole('button', { name: 'Show usage', exact: true }).waitFor({ timeout: 20_000 });
    assert.equal(claudeUsageRequests, 0);
    await page.getByRole('button', { name: 'Show usage', exact: true }).click();
    assert.equal(await page.getByRole('progressbar', { name: 'Claude 5h usage' }).getAttribute('aria-valuenow'), '35');
    assert.equal(await page.getByRole('progressbar', { name: 'Claude Weekly usage' }).getAttribute('aria-valuenow'), '70');
    assert.equal(await codexFive.count(), 0);
    await page.getByRole('button', { name: 'Agent tasks' }).click();
    await popup.locator('summary').filter({ hasText: 'Run test suite' }).click();
    await popup.getByText('300', { exact: true }).waitFor();
    assert.equal(await popup.getByText('Wrong session agent', { exact: true }).count(), 0);
    await page.keyboard.press('Escape');
    await popup.waitFor({ state: 'hidden' });
    const draft = page.locator('form textarea').first();
    await draft.fill('Keep this draft');
    await page.getByRole('button', { name: /^lite$/i }).click();
    for (let attempt = 0; attempt < 50 && outbound.length < 2; attempt += 1) await delay(100);
    assert.equal(outbound.at(-1)?.content, '/ponytail:ponytail lite');
    assert.equal(outbound.at(-1)?.sessionId, sessions.claude);
    assert.equal(await draft.inputValue(), 'Keep this draft');
    await page.getByRole('button', { name: 'lite', pressed: true, exact: true }).waitFor();
    await rm(claudeMode);
    await page.getByRole('button', { name: 'off', pressed: true, exact: true }).waitFor();
    console.log('Chat panel verified in Chromium for both providers, including task isolation and native command routing.');

    await page.getByRole('tab', { name: 'Files', exact: true }).click();
    const folder = page.getByRole('button', { name: 'src', exact: true });
    await folder.waitFor();
    assert.equal(await page.getByRole('button', { name: 'main.ts', exact: true }).count(), 0);
    await folder.press('Enter');
    await page.getByRole('button', { name: 'main.ts', exact: true }).waitFor();
    await page.getByRole('button', { name: 'test.php', exact: true }).click();
    await page.locator('.cm-line span[class]').filter({ hasText: /^echo$/ }).waitFor();
    await page.keyboard.press('Escape');
    if (process.env.VITE_DEVNOW_CODE_SERVER_URL) {
        const editor = page.getByRole('link', { name: 'Open Code Editor' });
        const expected = new URL(process.env.VITE_DEVNOW_CODE_SERVER_URL, origin);
        expected.searchParams.set('folder', project);
        assert.equal(await editor.getAttribute('href'), expected.href);
        assert.equal(await editor.getAttribute('target'), '_blank');
        await page.setViewportSize({ width: 390, height: 844 });
        await editor.waitFor({ state: 'visible' });
        await page.setViewportSize({ width: 1280, height: 720 });
    }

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
        const openProject = page.getByRole('button', { name: 'Open/Create Project', exact: true });
        assert.equal(await openProject.locator('svg.lucide-folder-open').count(), 1);
        await openProject.click();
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
} finally {
    await browser?.close();
    if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = new Promise((resolve) => child.once('exit', resolve));
        child.kill('SIGTERM');
        await stopped;
    }
    await rm(fixture, { recursive: true, force: true });
}
