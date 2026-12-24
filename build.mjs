import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, lstat, mkdir, mkdtemp, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { version as devnowVersion } from './devnow-version.mjs';

const root = path.dirname(fileURLToPath(import.meta.url));
const upstream = path.resolve(process.env.DEVNOW_UPSTREAM_DIR ?? '/usr/lib/node_modules/@cloudcli-ai/cloudcli');
const runtime = path.resolve(process.argv[2] ?? path.join(root, 'runtime'));
const upstreamRequire = createRequire(path.join(upstream, 'package.json'));
const { version } = upstreamRequire('./package.json');
assert.equal(version, '1.37.11', 'Review the local source patches before building against another release.');
const ts = upstreamRequire('typescript');

async function compile(source, destination) {
  const serverRoot = path.join(runtime, 'dist-server', 'server');
  const target = path.join(serverRoot, destination);
  const input = await readFile(path.resolve(root, source), 'utf8');
  const imports = input.replace(/(from\s+['"])@\/([^'"]+)/g, (_, from, specifier) => {
    const relative = path.relative(path.dirname(target), path.join(serverRoot, specifier));
    return from + (relative.startsWith('.') ? relative : './' + relative);
  });
  const { outputText, diagnostics } = ts.transpileModule(imports, {
    fileName: source,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    reportDiagnostics: true,
  });
  assert.ok(!diagnostics.length, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: (name) => name,
    getCurrentDirectory: () => root,
    getNewLine: () => '\n',
  }));
  await writeFile(target, outputText);
}

await mkdir(runtime, { recursive: true });
await Promise.all(['dist-server', 'LICENSE', 'public'].map((entry) =>
  cp(path.join(upstream, entry), path.join(runtime, entry), { recursive: true })));
await writeFile(path.join(runtime, 'package.json'), JSON.stringify({
  name: 'devnow',
  version: devnowVersion,
  productName: 'DevNow',
  type: 'module',
  private: true,
  upstreamVersion: version,
  homepage: 'https://github.com/alijvhr/DevNow',
  bugs: { url: 'https://github.com/alijvhr/DevNow/issues' },
  bin: { devnow: './dist-server/server/modules/cli/cli.js' },
}, null, 2) + '\n');
const apiDocsPath = path.join(runtime, 'public', 'api-docs.html');
const apiDocs = await readFile(apiDocsPath, 'utf8');
await writeFile(apiDocsPath, apiDocs.replaceAll('CloudCLI', 'DevNow'));
// Keep a private copy so a global CloudCLI upgrade cannot replace running dependencies.
const dependencies = path.join(runtime, 'node_modules');
const installed = await lstat(dependencies).catch((error) => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
if (!installed?.isDirectory()) {
  const staging = await mkdtemp(path.join(runtime, '.dependencies-'));
  try {
    const stagedDependencies = path.join(staging, 'node_modules');
    execFileSync('cp', ['-a', '--reflink=auto', path.join(upstream, 'node_modules'), stagedDependencies]);
    if (installed?.isSymbolicLink()) await rename(dependencies, path.join(staging, 'upstream-link'));
    try {
      await rename(stagedDependencies, dependencies);
    } catch (error) {
      if (installed?.isSymbolicLink()) await rename(path.join(staging, 'upstream-link'), dependencies);
      throw error;
    }
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}
// Preserve the existing frontend, or seed the installer with an independent copy.
const frontend = path.join(runtime, 'dist');
const installedFrontend = await lstat(frontend).catch((error) => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
if (!installedFrontend) await cp(path.join(upstream, 'dist'), frontend, { recursive: true });
else if (installedFrontend.isSymbolicLink()
  && await readlink(frontend) === path.join(upstream, 'dist')) {
  await rm(frontend);
  await cp(path.join(upstream, 'dist'), frontend, { recursive: true });
}
const providers = 'modules/providers';
await Promise.all([
  compile('patches/codex-models.provider.ts', `${providers}/list/codex/codex-models.provider.js`),
  compile('patches/codex-steering.ts', `${providers}/list/codex/codex-steering.js`),
  compile('patches/codex-async-questions.ts', `${providers}/list/codex/codex-async-questions.js`),
  compile('patches/codex-runtime.provider.ts', `${providers}/list/codex/codex-runtime.provider.js`),
  compile('patches/claude-runtime.provider.ts', `${providers}/list/claude/claude-runtime.provider.js`),
  compile('patches/shell-websocket.service.ts', 'modules/websocket/services/shell-websocket.service.js'),
  compile('patches/websocket-server.service.ts', 'modules/websocket/services/websocket-server.service.js'),
  compile('patches/provider-plugins.routes.ts', 'modules/system/provider-plugins.routes.js'),
  compile('patches/usage-report.routes.ts', 'modules/system/usage-report.routes.js'),
  compile('tests/codex-runtime.test.ts', `${providers}/tests/codex-runtime.test.js`),
  compile('tests/claude-runtime.test.ts', `${providers}/tests/claude-runtime.test.js`),
  compile('tests/usage-report.test.ts', 'modules/system/tests/usage-report.test.js'),
  compile('tests/detached-shell.test.ts', 'modules/websocket/tests/detached-shell.test.js'),
]);

const sourceFiles = [
  'index.ts',
  'modules/cli/cli.module.ts',
  'modules/cli/cli.service.ts',
  'modules/database/repositories/scheduled-messages.db.ts',
  'modules/database/repositories/sessions.db.ts',
  'modules/system/system.module.ts',
  'modules/projects/projects.routes.ts',
  'modules/projects/services/project-management.service.ts',
  'modules/file-tree/file-tree.routes.ts',
  'modules/file-tree/file-tree.service.ts',
  'modules/assets/assets.routes.ts',
  'modules/browser-use/browser-use.service.ts',
  'modules/plugins/plugin-process.service.ts',
  'modules/providers/list/codex/codex-app-server.client.ts',
  'modules/providers/list/codex/codex-sessions.provider.ts',
  'modules/providers/services/provider-capabilities.service.ts',
  'modules/providers/services/provider-token-usage.service.ts',
  'modules/providers/services/sessions.service.ts',
  'modules/scheduled-messages/scheduled-messages.routes.ts',
  'modules/websocket/services/chat-websocket.service.ts',
  'modules/scheduled-messages/services/scheduled-messages.service.ts',
  'modules/scheduled-messages/tests/scheduled-messages.test.ts',
  'shared/types.ts',
  'shared/utils.ts',
];
const sourceDir = await mkdtemp(path.join(os.tmpdir(), 'devnow-server-source-'));
try {
  for (const source of sourceFiles) {
    const target = path.join(sourceDir, 'server', source);
    await mkdir(path.dirname(target), { recursive: true });
    await cp(path.join(upstream, 'server', source), target);
  }
  execFileSync('git', [
    'apply',
    path.join(root, 'patches', 'open-project.patch'),
    path.join(root, 'patches', 'workspace-access.patch'),
    path.join(root, 'patches', 'lazy-file-tree.patch'),
    path.join(root, 'patches', 'ponytail-environment.patch'),
    path.join(root, 'patches', 'codex-app-server-steering.patch'),
    path.join(root, 'patches', 'codex-async-questions.patch'),
    path.join(root, 'patches', 'background-follow-up.patch'),
    path.join(root, 'patches', 'devnow-runtime.patch'),
    path.join(root, 'patches', 'attachment-size.patch'),
    path.join(root, 'patches', 'scheduled-message-edit.patch'),
    path.join(root, 'patches', 'codex-token-usage.patch'),
    path.join(root, 'patches', 'background-steer.patch'),
    path.join(root, 'patches', 'browser-runtime-reload.patch'),
  ], { cwd: sourceDir, stdio: 'inherit' });
  execFileSync('git', ['apply', path.join(root, 'patches', 'provider-plugins.patch')], { cwd: sourceDir, stdio: 'inherit' });
  await Promise.all(sourceFiles.filter((source) => source !== 'shared/types.ts').map((source) =>
    compile(path.join(sourceDir, 'server', source), source.replace(/\.ts$/, '.js'))));
} finally {
  await rm(sourceDir, { recursive: true, force: true });
}
