import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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
    await mkdir(project, { recursive: true });
    await mkdir(app);
    await writeFile(path.join(home, 'auth.db'), '', { mode: 0o600 });
    for (const entry of ['dist-server', 'package.json', 'public']) {
        await cp(path.join(local, 'runtime', entry), path.join(app, entry), { recursive: true });
    }
    await symlink(path.join(local, 'runtime', 'node_modules'), path.join(app, 'node_modules'));
    await symlink(built, path.join(app, 'dist'));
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
    const page = await browser.newPage({ serviceWorkers: 'block' });
    await page.addInitScript((value) => localStorage.setItem('auth-token', value), token);
    const outbound = [];
    // Keep the real socket connection for status/replay while intercepting turns before any inference.
    await page.routeWebSocket(/\/ws\?/, (socket) => {
        const server = socket.connectToServer();
        socket.onMessage((message) => {
            const frame = JSON.parse(String(message));
            if (frame.type === 'chat.send' || frame.type === 'chat.edit-send') outbound.push(frame);
            else server.send(message);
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
    const codexFive = page.getByRole('progressbar', { name: 'Codex 5h usage' });
    await codexFive.waitFor({ timeout: 20_000 });
    assert.equal(await codexFive.getAttribute('aria-valuenow'), '25');
    assert.equal(await page.getByRole('progressbar', { name: 'Codex Weekly usage' }).getAttribute('aria-valuenow'), '60');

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
    console.log('Chat panel verified in Chromium for both providers, including task isolation and native command routing.');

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
        await page.getByTitle('Create new project', { exact: true }).click();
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
