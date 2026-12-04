// Apply the native Ponytail preferences through CloudCLI's authenticated plugin proxy.
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';

const base = homedir();
const config = path.join(base, '.config', 'ponytail', 'config.json');
const band = path.join(base, '.claude', '.ponytail-band');
const modes = ['off', 'lite', 'full', 'ultra'];

function read(filename, defaultValue) {
    try {
        return readFileSync(filename, 'utf8').replace(/^\uFEFF/, '');
    } catch (error) {
        if (error.code === 'ENOENT') return defaultValue;
        throw error;
    }
}

function readConfig() {
    const current = JSON.parse(read(config, '{}'));
    if (!current || typeof current !== 'object' || Array.isArray(current)) {
        throw new Error('Invalid Ponytail configuration');
    }
    return current;
}

function write(filename, data) {
    mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const staging = `${filename}.${randomUUID()}.tmp`;
    try {
        writeFileSync(staging, data, { mode: 0o600, flag: 'wx' });
        renameSync(staging, filename);
    } finally {
        rmSync(staging, { force: true });
    }
}

function authorized(req) {
    const provided = req.headers['x-plugin-secret-control-key'];
    if (typeof provided !== 'string' || !/^[a-f0-9]{64}$/.test(provided)) return false;
    const keys = JSON.parse(read(path.join(base, '.claude-code-ui', 'plugins.json'), '{}'));
    const key = keys['ponytail-controls']?.secrets?.['control-key'];
    return typeof key === 'string' && /^[a-f0-9]{64}$/.test(key)
        && timingSafeEqual(Buffer.from(provided, 'hex'), Buffer.from(key, 'hex'));
}

function state() {
    const current = readConfig();
    const mode = typeof current.defaultMode === 'string' ? current.defaultMode.trim().toLowerCase() : '';
    return { mode: modes.includes(mode) ? mode : 'full', showBand: read(band, '').trim() !== 'off' };
}

const server = createServer((req, res) => {
    const send = (status, data) => {
        res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(data));
    };

    try {
        if (!authorized(req)) return send(403, { error: 'Access denied' });
        const url = new URL(req.url, 'http://localhost');
        if (req.method === 'GET' && url.pathname === '/settings') return send(200, state());
        if (req.method === 'POST' && url.pathname === '/mode') {
            const mode = url.searchParams.get('value');
            if (!modes.includes(mode)) return send(400, { error: 'Invalid Ponytail mode' });
            const previous = state();
            write(config, JSON.stringify({ ...readConfig(), defaultMode: mode }, null, 2) + '\n');
            return send(200, { ...previous, mode });
        }
        if (req.method === 'POST' && url.pathname === '/band') {
            const value = url.searchParams.get('value');
            const previous = state();
            if (value === 'show') rmSync(band, { force: true });
            else if (value === 'hide') write(band, 'off');
            else return send(400, { error: 'Invalid band visibility' });
            return send(200, { ...previous, showBand: value === 'show' });
        }
        return send(404, { error: 'Unknown endpoint' });
    } catch {
        return send(500, { error: 'Unable to read or save Ponytail preferences' });
    }
});

process.stdout.on('error', () => {});
server.listen(0, '127.0.0.1', () => {
    process.stdout.write(JSON.stringify({ ready: true, port: server.address().port }) + '\n');
});
const parent = process.ppid;
setInterval(() => {
    if (parent !== process.ppid) process.exit(0);
}, 5000).unref();
