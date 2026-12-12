import { test } from 'node:test';
import assert from 'node:assert/strict';
import { barSegments, baseName, formatTokens, groupByPlugin } from '../chat-panel/token-usage.ts';

test('formats tokens with k and M units', () => {
    assert.deepEqual([0, -1, NaN, 950, 1000, 12345, 99949, 100000, 999499, 999500, 2_400_000].map(formatTokens),
        ['0', '0', '0', '950', '1.0k', '12.3k', '99.9k', '100k', '999k', '1.0M', '2.4M']);
});

test('takes the basename of unix and windows paths', () => {
    assert.equal(baseName('/a/b/CLAUDE.md'), 'CLAUDE.md');
    assert.equal(baseName('C:\\x\\AGENTS.md'), 'AGENTS.md');
    assert.equal(baseName(''), '');
});

test('groups skills by plugin, null plugin as User/Project, largest first', () => {
    const groups = groupByPlugin([
        { name: 'a', plugin: null, tokens: 5 }, { name: 'b', plugin: 'ecc', tokens: 10 },
        { name: 'c', plugin: 'ecc', tokens: 30 }, { name: 'd', plugin: null, tokens: 1 },
    ]);
    assert.deepEqual(groups.map((group) => [group.plugin, group.tokens, group.items.map((item) => item.name)]),
        [['ecc', 40, ['c', 'b']], ['User/Project', 6, ['a', 'd']]]);
});

test('bar shows used categories then free, skipping buffer and deferred', () => {
    const segments = barSegments([
        { id: 'free', kind: 'free', tokens: 750 }, { id: 'sys', kind: 'used', tokens: 200 },
        { id: 'buf', kind: 'buffer', tokens: 50 }, { id: 'mem', kind: 'used', tokens: 0 },
    ], 1000);
    assert.deepEqual(segments.map((segment) => [segment.id, segment.percent]), [['sys', 20], ['free', 75]]);
    assert.deepEqual(barSegments([], 0), []);
});
