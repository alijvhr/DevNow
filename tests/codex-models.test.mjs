import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  CODEX_PREDEFINED_MODELS,
  CodexProviderModels,
} from '../runtime/dist-server/server/modules/providers/list/codex/codex-models.provider.js';

const astra = {
  slug: 'gpt-6.3-astra',
  display_name: 'GPT-6.3-Astra',
  visibility: 'list',
  default_reasoning_level: 'low',
  supported_reasoning_levels: [{ effort: 'low' }, { effort: 'persistent' }],
};
const sol = { ...astra, slug: 'gpt-6.2-sol', display_name: 'GPT-6.2-Sol' };

test('Codex model discovery prefers the refreshed catalog and falls back locally', async (t) => {
  const fixture = await mkdtemp(path.join(os.tmpdir(), 'devnow-codex-models-'));
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const previousEnv = { PATH: process.env.PATH, CODEX_HOME: process.env.CODEX_HOME };
  process.env.PATH = [fixture, process.env.PATH].join(path.delimiter);
  process.env.CODEX_HOME = fixture;
  t.after(() => {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });

  const catalog = (models) => JSON.stringify({ models });
  const calls = path.join(fixture, 'calls');
  await writeFile(path.join(fixture, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
const [, , ...args] = process.argv;
if (args[0] === '--version') {
  console.log('codex-cli 99.0.0');
} else {
  const name = args.includes('--bundled') ? 'bundled' : 'refreshed';
  fs.appendFileSync(${JSON.stringify(calls)}, name + '\\n');
  console.log(fs.readFileSync(require('node:path').join(__dirname, name), 'utf8'));
}
`, { mode: 0o700 });

  await writeFile(path.join(fixture, 'config.toml'), 'model = "gpt-6.2-sol"\n');
  await writeFile(path.join(fixture, 'refreshed'), catalog([astra, sol, { ...astra, slug: 'hidden', visibility: 'hide' }]));
  await writeFile(path.join(fixture, 'bundled'), catalog([sol]));
  const provider = new CodexProviderModels();
  const [first, concurrent] = await Promise.all([provider.getSupportedModels(), provider.getSupportedModels()]);
  assert.strictEqual(concurrent, first);
  assert.deepEqual(first.OPTIONS.map(({ value }) => value), [astra.slug, sol.slug]);
  assert.deepEqual(first.OPTIONS[0].effort.values.map(({ value }) => value), ['low', 'persistent']);
  assert.equal(first.DEFAULT, sol.slug);
  assert.equal(await readFile(calls, 'utf8'), 'refreshed\n');

  await writeFile(path.join(fixture, 'refreshed'), '{}');
  const offline = await new CodexProviderModels().getSupportedModels();
  assert.deepEqual(offline.OPTIONS.map(({ value }) => value), [sol.slug]);
  assert.equal(await readFile(calls, 'utf8'), 'refreshed\nrefreshed\nbundled\n');

  await writeFile(path.join(fixture, 'bundled'), 'invalid JSON');
  assert.deepEqual(await new CodexProviderModels().getSupportedModels(), CODEX_PREDEFINED_MODELS);
});
