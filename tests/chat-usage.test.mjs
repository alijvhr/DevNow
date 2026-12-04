import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getUsage } from '../chat-panel/usage.ts';

const response = (data) => ({ ok: true, json: async () => data });

test('normalizes Claude usage and coalesces requests', async () => {
    let calls = 0;
    const rpc = async (...args) => {
        calls++;
        assert.deepEqual(args, ['claude-usage', 'GET', 'live']);
        return response({ stale: true, limits: [
            { kind: 'session', percent: 24, resetsAt: '2026-12-02T22:00:00Z' },
            { kind: 'weekly_scoped', percent: 88 },
            { kind: 'weekly_all', percent: 53 },
        ] });
    };
    const [first, second] = await Promise.all([getUsage('claude', rpc), getUsage('claude', rpc)]);
    assert.equal(calls, 1);
    assert.deepEqual(first, second);
    assert.deepEqual(first.windows, [
        { label: '5h', percent: 24, resetsAt: '2026-12-02T22:00:00Z' },
        { label: 'Weekly', percent: 53, resetsAt: null },
    ]);
    assert.equal(first.stale, true);
    await getUsage('claude', rpc);
    assert.equal(calls, 1);
});

test('selects Codex account windows by duration', async () => {
    const rpc = async (...args) => {
        assert.deepEqual(args, ['codex-usage', 'GET', 'rate-limits']);
        return response({ limits: [{ id: 'codex', windows: [
            { windowDurationMins: 10080, usedPercent: 70, resetsAt: '2026-12-08T00:00:00Z' },
            { windowDurationMins: 300, usedPercent: 20, resetsAt: 'invalid' },
        ] }] });
    };
    const result = await getUsage('codex', rpc);
    assert.deepEqual(result.windows, [
        { label: '5h', percent: 20, resetsAt: null },
        { label: 'Weekly', percent: 70, resetsAt: '2026-12-08T00:00:00Z' },
    ]);
});

test('handles unsupported providers and RPC failures without exposing exceptions', async () => {
    assert.equal(await getUsage('toString', () => { throw Error('unexpected'); }), null);
    const result = await getUsage('claude', async () => { throw Error('private details'); });
    assert.deepEqual(result, { provider: 'claude', windows: [], stale: false, error: 'Usage unavailable.' });
});
