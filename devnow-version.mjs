import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const project = fileURLToPath(new URL('.', import.meta.url));
const tag = process.env.DEVNOW_VERSION ?? execFileSync(
    'git', ['describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*.[0-9]*.[0-9]*'],
    { cwd: project, encoding: 'utf8' },
).trim();

export const version = tag.replace(/^v/, '');
assert.match(version, /^\d+\.\d+\.\d+$/, 'Set DEVNOW_VERSION to the DevNow release version.');

if (process.argv[1] === fileURLToPath(import.meta.url)) console.log(version);
