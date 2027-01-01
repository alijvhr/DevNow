import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { cp, lstat, mkdir, mkdtemp, readdir, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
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

/** Compiles one patched server file of `sourceDir` into the runtime; `source` is relative to server/. */
async function compile(sourceDir, source) {
  const serverRoot = path.join(runtime, 'dist-server', 'server');
  const target = path.join(serverRoot, source.replace(/\.ts$/, '.js'));
  const input = await readFile(path.join(sourceDir, 'server', source), 'utf8');
  const imports = input.replace(/((?:from|import)\s*\(?\s*['"])@\/([^'"]+)/g, (_, statement, specifier) => {
    const relative = path.relative(path.dirname(target), path.join(serverRoot, specifier));
    return statement + (relative.startsWith('.') ? relative : './' + relative);
  });
  const { outputText, diagnostics } = ts.transpileModule(imports, {
    fileName: source,
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext, allowJs: true },
    reportDiagnostics: true,
  });
  assert.ok(!diagnostics.length, ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCanonicalFileName: (name) => name,
    getCurrentDirectory: () => root,
    getNewLine: () => '\n',
  }));
  await mkdir(path.dirname(target), { recursive: true });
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
// Patch a copy of the upstream server sources, then compile the files the patches touch.
const patchDir = path.join(root, 'patches', 'server');
const patches = (await readdir(patchDir)).filter((name) => name.endsWith('.patch')).map((name) => path.join(patchDir, name));
const sourceDir = await mkdtemp(path.join(os.tmpdir(), 'devnow-server-source-'));
try {
  await cp(path.join(upstream, 'server'), path.join(sourceDir, 'server'), { recursive: true });
  // A repository above the temp dir (the Codex sandbox leaves /tmp/.git) would make git apply skip every file.
  const env = { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(sourceDir) };
  execFileSync('git', ['apply', ...patches], { cwd: sourceDir, env, stdio: 'inherit' });
  const changed = execFileSync('git', ['apply', '--numstat', ...patches], { cwd: sourceDir, env, encoding: 'utf8' })
    .trim().split('\n').map((line) => path.relative('server', line.split('\t')[2]));
  await Promise.all(changed.filter((source) => /\.(?:ts|js)$/.test(source)).map((source) => (
    existsSync(path.join(sourceDir, 'server', source))
      ? compile(sourceDir, source)
      : rm(path.join(runtime, 'dist-server', 'server', source.replace(/\.ts$/, '.js')), { force: true })
  )));
} finally {
  await rm(sourceDir, { recursive: true, force: true });
}
