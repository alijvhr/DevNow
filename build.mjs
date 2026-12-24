import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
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
// Copy only what the server imports: upstream also lists its frontend packages, and the
// served frontend is prebuilt.
const dependencies = path.join(runtime, 'node_modules');
const installed = await lstat(dependencies).catch((error) => {
  if (error.code !== 'ENOENT') throw error;
  return null;
});
const serverPackages = serverDependencyClosure();
const staging = await mkdtemp(path.join(runtime, '.dependencies-'));
try {
  const stagedDependencies = path.join(staging, 'node_modules');
  for (const relative of serverPackages) {
    await mkdir(path.dirname(path.join(stagedDependencies, relative)), { recursive: true });
    execFileSync('cp', ['-a', '--reflink=auto', path.join(upstream, 'node_modules', relative),
      path.join(stagedDependencies, relative)]);
  }
  if (installed) await rename(dependencies, path.join(staging, 'previous'));
  try {
    await rename(stagedDependencies, dependencies);
  } catch (error) {
    if (installed) await rename(path.join(staging, 'previous'), dependencies);
    throw error;
  }
} finally {
  await rm(staging, { recursive: true, force: true });
}

/** Package directories, relative to node_modules, reachable from the server's own imports. */
function serverDependencyClosure() {
  const modules = path.join(upstream, 'node_modules');
  const source = execFileSync('grep', ['-rhoE', '--include=*.js',
    String.raw`(from|import|require)\s*\(?\s*['"][^'"./][^'"]*['"]`, path.join(upstream, 'dist-server')], { encoding: 'utf8' });
  const roots = new Set(source.split('\n').map((line) => /['"]([^'"]+)['"]/.exec(line)?.[1])
    .filter((name) => name && !name.startsWith('node:'))
    .map((name) => /^(@[^/]+\/[^/]+|[^/]+)/.exec(name)[1]));
  const onPath = (command) => {
    try {
      execFileSync('sh', ['-c', 'command -v "$1"', 'sh', command], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  };
  // On Linux and macOS DevNow always starts the `claude` on PATH, so the SDK's own binary
  // never runs. Codex prefers the user's CLI when it is at least as new; keep the bundled
  // one only when the build host has none.
  const skipped = [
    ...(process.platform === 'win32' ? [] : [/^@anthropic-ai\/claude-agent-sdk-/]),
    ...(onPath('codex') ? [/^@openai\/codex-(?!sdk$)/] : []),
  ];
  const found = new Set();
  const resolve = (name, from) => {
    for (let dir = from; ; dir = path.dirname(dir)) {
      const candidate = path.join(dir, path.basename(dir) === 'node_modules' ? '' : 'node_modules', name);
      if (existsSync(path.join(candidate, 'package.json'))) return candidate;
      if (dir === modules || dir === path.dirname(dir)) return null;
    }
  };
  const visit = (name, from) => {
    if (skipped.some((pattern) => pattern.test(name))) return;
    const dir = resolve(name, from);
    if (!dir || found.has(dir)) return;
    found.add(dir);
    const manifest = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    for (const dependency of Object.keys({ ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies })) {
      visit(dependency, dir);
    }
  };
  for (const name of roots) visit(name, modules);
  assert.ok(found.has(path.join(modules, 'express')), 'The server import scan found no dependencies.');
  // Nested copies live inside their parent's directory, which is copied whole.
  const relative = [...found].map((dir) => path.relative(modules, dir)).sort();
  return relative.filter((entry) => !relative.some((parent) => entry.startsWith(parent + path.sep + 'node_modules' + path.sep)));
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
  compile('patches/claude-models.provider.ts', `${providers}/list/claude/claude-models.provider.js`),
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
