import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { symlink } from 'node:fs/promises';

const root = path.dirname(fileURLToPath(import.meta.url));
const upstream = '/usr/lib/node_modules/@cloudcli-ai/cloudcli';
const runtime = path.join(root, 'runtime');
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
await Promise.all(['dist-server', 'package.json', 'LICENSE', 'public'].map((entry) =>
  cp(path.join(upstream, entry), path.join(runtime, entry), { recursive: true })));
const apiDocsPath = path.join(runtime, 'public', 'api-docs.html');
const apiDocs = await readFile(apiDocsPath, 'utf8');
await writeFile(apiDocsPath, apiDocs.replaceAll('CloudCLI', 'DevNow'));
await Promise.all(['node_modules', 'dist'].map(async (entry) => {
  try {
    await symlink(path.join(upstream, entry), path.join(runtime, entry), 'dir');
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
}));
const providers = 'modules/providers';
await Promise.all([
  compile('patches/codex-models.provider.ts', `${providers}/list/codex/codex-models.provider.js`),
  compile('patches/codex-steering.ts', `${providers}/list/codex/codex-steering.js`),
  compile('patches/codex-runtime.provider.ts', `${providers}/list/codex/codex-runtime.provider.js`),
  compile('patches/claude-runtime.provider.ts', `${providers}/list/claude/claude-runtime.provider.js`),
  compile('patches/shell-websocket.service.ts', 'modules/websocket/services/shell-websocket.service.js'),
  compile('patches/websocket-server.service.ts', 'modules/websocket/services/websocket-server.service.js'),
  compile('tests/codex-runtime.test.ts', `${providers}/tests/codex-runtime.test.js`),
  compile('tests/claude-runtime.test.ts', `${providers}/tests/claude-runtime.test.js`),
]);

const sourceFiles = [
  'modules/projects/projects.routes.ts',
  'modules/projects/services/project-management.service.ts',
  'modules/file-tree/file-tree.routes.ts',
  'modules/file-tree/file-tree.service.ts',
  'modules/plugins/plugin-process.service.ts',
  'modules/providers/list/codex/codex-app-server.client.ts',
  'modules/providers/services/provider-capabilities.service.ts',
  'modules/providers/services/sessions.service.ts',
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
    path.join(root, 'patches', 'background-follow-up.patch'),
  ], { cwd: sourceDir, stdio: 'inherit' });
  await Promise.all(sourceFiles.filter((source) => source !== 'shared/types.ts').map((source) =>
    compile(path.join(sourceDir, 'server', source), source.replace(/\.ts$/, '.js'))));
} finally {
  await rm(sourceDir, { recursive: true, force: true });
}
