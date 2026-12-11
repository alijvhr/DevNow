import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { createFileTreeService } from '../runtime/dist-server/server/modules/file-tree/file-tree.service.js';

test('shallow listings open only the requested folder and reject an outside symlink', async (t) => {
    const fixture = await fs.mkdtemp(path.join(os.tmpdir(), 'devnow-shallow-tree-'));
    t.after(() => fs.rm(fixture, { recursive: true, force: true }));
    const root = path.join(fixture, 'project');
    const source = path.join(root, 'src');
    await fs.mkdir(path.join(source, 'nested'), { recursive: true });
    await fs.mkdir(path.join(root, '.idea'));
    await fs.mkdir(path.join(root, '.git'));
    await fs.writeFile(path.join(root, '.gitignore'), 'local.txt\n.idea/\n');
    await fs.writeFile(path.join(source, 'local.txt'), '');
    await fs.writeFile(path.join(source, '.hidden'), '');
    await fs.writeFile(path.join(source, 'main.ts'), '');
    await fs.symlink(fixture, path.join(root, 'outside'));

    const opened = [];
    const service = createFileTreeService({
        fileSystem: {
            access: fs.access,
            lstat: fs.lstat,
            readTextFile: (file) => fs.readFile(file, 'utf8'),
            stat: fs.stat,
            async *openDirectory(directory) {
                opened.push(directory);
                yield* await fs.opendir(directory);
            },
        },
        projects: { getProjectPathById: async () => root },
        fileSystemConcurrency: 4,
        logger: { error: (...args) => assert.fail(args.join(' ')) },
    });
    const list = (directory) => service.listProjectFiles('project-1', { respectGitignore: false, directory });

    const rootItems = await list('.');
    assert.ok(rootItems.some(({ name }) => name === '.idea'));
    assert.ok(!rootItems.some(({ name }) => name === '.git'));
    assert.equal(rootItems.find(({ name }) => name === 'src').children, undefined);
    assert.deepEqual(opened, [root]);

    const items = await list(source);
    assert.deepEqual(items.map(({ name }) => name), ['nested', '.hidden', 'local.txt', 'main.ts']);
    assert.equal(items[0].children, undefined);
    await assert.rejects(list('outside'), { statusCode: 403 });
    await assert.rejects(list('..'), { statusCode: 403 });
    assert.deepEqual(opened, [root, source]);
    const filtered = await service.listProjectFiles('project-1', { respectGitignore: true, directory: source });
    assert.deepEqual(filtered.map(({ name }) => name), ['nested', '.hidden', 'main.ts']);
});

test('a shallow listing can return more than ten thousand sibling files', async () => {
    const count = 10_001;
    const root = '/workspace';
    const service = createFileTreeService({
        fileSystem: {
            async access() {},
            async *openDirectory(directory) {
                assert.equal(directory, root);
                for (let index = 0; index < count; index++) {
                    yield { name: `file-${index}`, isDirectory: () => false };
                }
            },
            async lstat() {
                return { size: 0, mtime: new Date(0), mode: 0o644, isSymbolicLink: () => false };
            },
        },
        projects: { getProjectPathById: async () => root },
        fileSystemConcurrency: 4,
        logger: { error: (...args) => assert.fail(args.join(' ')) },
    });

    const shallow = await service.listProjectFiles('project-1', { respectGitignore: false, directory: '.' });
    assert.equal(shallow.length, count);
    await assert.rejects(service.listProjectFiles('project-1'), { statusCode: 413 });
});
