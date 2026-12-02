#!/usr/bin/env node
/* eslint-disable no-console */

import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { createVSIX, listFiles } from '@vscode/vsce';
import {
  downloadAndUnzipVSCode,
  resolveCliArgsFromVSCodeExecutablePath,
  runTests,
} from '@vscode/test-electron';
import { createQuietHostStream, filterHostNoise } from './quiet-host-stream.mjs';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sandbox = mkdtempSync(join(tmpdir(), 'gm-vsix-'));
const candidate = join(sandbox, 'candidate');
const vsixPath = join(sandbox, 'ghcp-mem-smoke.vsix');
const userData = join(sandbox, 'ud');
const extensions = join(sandbox, 'ext');
const home = join(sandbox, 'home');
const workspace = join(sandbox, 'workspace');
const encUserData = join(sandbox, 'ud-enc');
const encHome = join(sandbox, 'home-enc');
const encWorkspace = join(sandbox, 'workspace-enc');
const EXPECTED_PAYLOAD = [
  'CHANGELOG.md',
  'LICENSE',
  'README.md',
  'SECURITY.md',
  'images/demo/install-animation.png',
  'images/demo/pipeline-animation.png',
  'images/icon.png',
  'out/agentBridge.js',
  'out/ciSeeder.js',
  'out/extension.js',
  'out/mcpServer.js',
  'package.json',
  'walkthroughs/capture.md',
  'walkthroughs/chat.md',
  'walkthroughs/configure.md',
].sort();

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, {
    cwd,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
    shell: process.platform === 'win32',
  });
  if (result.stdout) process.stdout.write(filterHostNoise(result.stdout));
  if (result.stderr) process.stderr.write(filterHostNoise(result.stderr));
  if (result.status !== 0) throw new Error(`${command} exited with ${result.status}`);
}

function seedWorkspace() {
  mkdirSync(workspace, { recursive: true });
  for (let i = 0; i < 3; i++) {
    writeFileSync(join(workspace, `installed${i}.ts`), `export const installed${i} = ${i};\n`);
  }
  mkdirSync(join(encWorkspace, '.vscode'), { recursive: true });
  for (let i = 0; i < 3; i++) {
    writeFileSync(
      join(encWorkspace, `installed-enc${i}.ts`),
      `export const installedEnc${i} = ${i};\n`,
    );
  }
  writeFileSync(
    join(encWorkspace, '.vscode', 'settings.json'),
    JSON.stringify({ 'ghcpMem.storageEncryption': 'os-keychain' }, null, 2),
  );
}

function profileArgs(targetWorkspace = workspace, targetUserData = userData) {
  return [
    targetWorkspace,
    `--user-data-dir=${targetUserData}`,
    `--extensions-dir=${extensions}`,
    '--disable-workspace-trust',
    '--disable-updates',
    '--disable-crash-reporter',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-gpu',
    ...(process.platform === 'linux' ? ['--password-store=basic'] : []),
  ];
}

try {
  cpSync(root, candidate, {
    recursive: true,
    filter(source) {
      const relative = source === root ? '' : source.slice(root.length + 1);
      const first = relative.split(/[\\/]/)[0];
      return (
        !['.git', '.vscode-test', 'node_modules', 'out-test', '.bench-cache'].includes(first) &&
        !relative.endsWith('.vsix')
      );
    },
  });

  const candidatePackage = join(candidate, 'package.json');
  const manifest = JSON.parse(readFileSync(candidatePackage, 'utf8'));
  delete manifest.scripts['vscode:prepublish'];
  writeFileSync(candidatePackage, `${JSON.stringify(manifest, null, 2)}\n`);

  const files = (await listFiles({ cwd: root, packagedDependencies: [] })).sort();
  const unexpected = files.filter((file) => !EXPECTED_PAYLOAD.includes(file));
  const missing = EXPECTED_PAYLOAD.filter((file) => !files.includes(file));
  if (unexpected.length > 0 || missing.length > 0) {
    throw new Error(
      `VSIX payload drifted from the allowlist; unexpected=[${unexpected.join(', ')}], missing=[${missing.join(', ')}]`,
    );
  }

  await createVSIX({
    cwd: candidate,
    packagePath: vsixPath,
    dependencies: false,
    updatePackageJson: false,
    gitTagVersion: false,
  });
  console.log(`[vsix-smoke] selected ${files.length} extension payload files`);

  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new Error('VSIX install/restart smoke needs DISPLAY; run under xvfb-run on Linux');
  }

  const executable = await downloadAndUnzipVSCode('stable');
  const [cli, ...rawCliArgs] = resolveCliArgsFromVSCodeExecutablePath(executable);
  const cliArgs = rawCliArgs.filter(
    (arg, index, arr) =>
      !arg.startsWith('--user-data-dir') &&
      !arg.startsWith('--extensions-dir') &&
      !(
        index > 0 &&
        (arr[index - 1] === '--user-data-dir' || arr[index - 1] === '--extensions-dir')
      ),
  );
  for (const dir of [userData, extensions, home, encUserData, encHome]) {
    mkdirSync(dir, { recursive: true });
  }
  run(cli, [
    ...cliArgs,
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensions}`,
    '--install-extension',
    vsixPath,
    '--force',
  ]);
  run(cli, [
    ...cliArgs,
    `--user-data-dir=${userData}`,
    `--extensions-dir=${extensions}`,
    '--list-extensions',
    '--show-versions',
  ]);

  const installedRoot = readdirSync(extensions).find((name) =>
    name.startsWith('itcredibl.ghcp-mem-'),
  );
  if (!installedRoot) throw new Error('installed extension was not found');
  const installedExtension = join(extensions, installedRoot);
  const extensionTestsPath = join(root, 'out-test', 'src', 'test', 'integration', 'runner.js');
  run(process.execPath, [
    join(root, 'scripts', 'smoke-mcp.mjs'),
    join(installedExtension, 'out', 'mcpServer.js'),
  ]);
  run(process.execPath, [
    join(root, 'node_modules', 'typescript', 'bin', 'tsc'),
    '-p',
    'tsconfig.test.json',
  ]);
  seedWorkspace();

  const phases = [
    {
      phase: 'installed-write',
      targetWorkspace: workspace,
      targetUserData: userData,
      targetHome: home,
    },
    {
      phase: 'installed-restart',
      targetWorkspace: workspace,
      targetUserData: userData,
      targetHome: home,
    },
    {
      phase: 'installed-encrypted',
      targetWorkspace: encWorkspace,
      targetUserData: encUserData,
      targetHome: encHome,
    },
  ];
  for (const { phase, targetWorkspace, targetUserData, targetHome } of phases) {
    const exitCode = await runTests({
      vscodeExecutablePath: executable,
      extensionDevelopmentPath: installedExtension,
      extensionTestsPath,
      launchArgs: profileArgs(targetWorkspace, targetUserData),
      stdout: createQuietHostStream(process.stdout),
      stderr: createQuietHostStream(process.stderr),
      extensionTestsEnv: {
        GHCP_MEM_ITEST_PHASE: phase,
        HOME: targetHome,
        USERPROFILE: targetHome,
      },
    });
    if (exitCode !== 0) throw new Error(`${phase} exited with ${exitCode}`);
  }
  console.log('[vsix-smoke] installed artifact, restart persistence, and encryption passed');
} finally {
  if (process.env.GHCP_MEM_ITEST_KEEP === '1') {
    console.log(`[vsix-smoke] keeping sandbox: ${sandbox}`);
  } else {
    rmSync(sandbox, { recursive: true, force: true });
  }
}
