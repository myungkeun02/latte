import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { DevHub, LocalDevService } from '@ax-devstudio/core';
import {
  AppDeviceStore,
  createDaemonServer,
  DevOrgStore,
  FALLBACK_DAEMON_VERSION,
  LocalTelemetryStore,
  readDaemonPackageVersion,
} from '../src/index.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DAEMON_CLI_DIST = fileURLToPath(new URL('../dist/cli.js', import.meta.url));

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

const DAEMON_PKG_PATH = fileURLToPath(new URL('../package.json', import.meta.url));
const SERVER_SRC_PATH = fileURLToPath(new URL('../src/server.ts', import.meta.url));
const CLI_SRC_PATH = fileURLToPath(new URL('../src/cli.ts', import.meta.url));

describe('daemon server dynamic package version', () => {
  it('loads version dynamically from packages/daemon/package.json without hardcoding 0.1.0', async () => {
    const pkg = JSON.parse(await fs.readFile(DAEMON_PKG_PATH, 'utf8')) as { version: string };
    expect(pkg.version).toMatch(/^\d+\.\d+\.\d+/);
    expect(readDaemonPackageVersion()).toBe(pkg.version);

    const serverSource = await fs.readFile(SERVER_SRC_PATH, 'utf8');
    expect(serverSource).not.toContain("'0.1.0'");
    expect(serverSource).not.toContain('"0.1.0"');

    const cliSource = await fs.readFile(CLI_SRC_PATH, 'utf8');
    expect(cliSource).not.toContain("'0.1.0'");
    expect(cliSource).not.toContain('"0.1.0"');
  });

  it('reads custom package.json versions dynamically and falls back safely when missing or invalid', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-ver-'));
    cleanups.push(() => fs.rm(dir, { recursive: true, force: true }).catch(() => undefined));

    const customPkg = path.join(dir, 'package.json');
    await fs.writeFile(customPkg, JSON.stringify({ name: '@ax-devstudio/daemon', version: '9.4.2-rc.1' }), 'utf8');
    expect(readDaemonPackageVersion(customPkg)).toBe('9.4.2-rc.1');

    const badJsonPkg = path.join(dir, 'bad.json');
    await fs.writeFile(badJsonPkg, '{broken', 'utf8');
    expect(readDaemonPackageVersion(badJsonPkg)).toBe(FALLBACK_DAEMON_VERSION);

    const emptyVerPkg = path.join(dir, 'empty.json');
    await fs.writeFile(emptyVerPkg, JSON.stringify({ version: '   ' }), 'utf8');
    expect(readDaemonPackageVersion(emptyVerPkg)).toBe(FALLBACK_DAEMON_VERSION);

    expect(readDaemonPackageVersion(path.join(dir, 'does-not-exist.json'))).toBe(FALLBACK_DAEMON_VERSION);
  });

  it('reports the package.json version on /m/health and /m/v1/app/status', async () => {
    const pkg = JSON.parse(await fs.readFile(DAEMON_PKG_PATH, 'utf8')) as { version: string };
    const axHome = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-ver-home-'));
    const userHome = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-ver-user-'));
    cleanups.push(() => fs.rm(axHome, { recursive: true, force: true }).catch(() => undefined));
    cleanups.push(() => fs.rm(userHome, { recursive: true, force: true }).catch(() => undefined));

    const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
    const devOrg = new DevOrgStore(path.join(axHome, 'dev-studio', 'organize.json'));
    const telemetry = new LocalTelemetryStore(path.join(axHome, 'telemetry.db'));
    const local = new LocalDevService({ axHome, userHome, hostId: 'local' });
    const hub = new DevHub({ local, localLabel: 'Test Host' });
    const localToken = 'local-version-test-token-12345';

    const daemon = createDaemonServer({
      host: '127.0.0.1',
      port: 0,
      hub,
      devices,
      devOrg,
      telemetry,
      localToken,
      userHome,
    });
    const addr = await daemon.listen(0, '127.0.0.1');
    cleanups.push(async () => {
      await daemon.close();
      telemetry.close();
    });

    const baseUrl = `http://127.0.0.1:${addr.port}`;
    const health = (await fetch(`${baseUrl}/m/health`).then((r) => r.json())) as { ok: boolean; version: string };
    expect(health.ok).toBe(true);
    expect(health.version).toBe(pkg.version);

    const status = (await fetch(`${baseUrl}/m/v1/app/status`, {
      headers: { Authorization: `Bearer ${localToken}` },
    }).then((r) => r.json())) as { ok: boolean; serverInfo: { version: string } };
    expect(status.ok).toBe(true);
    expect(status.serverInfo.version).toBe(pkg.version);
  });

  it('preserves the real package.json version (never 0.0.0) in a standalone esbuild bundle without adjacent package.json', async () => {
    const pkg = JSON.parse(await fs.readFile(DAEMON_PKG_PATH, 'utf8')) as { version: string };
    const bundleDir = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-bundle-ver-'));
    cleanups.push(() => fs.rm(bundleDir, { recursive: true, force: true }).catch(() => undefined));

    const outfile = path.join(bundleDir, 'cli.mjs');
    await execFileAsync(
      'pnpm',
      [
        '--dir',
        REPO_ROOT,
        'exec',
        'esbuild',
        DAEMON_CLI_DIST,
        '--bundle',
        '--platform=node',
        '--target=node22',
        '--format=esm',
        `--outfile=${outfile}`,
        '--banner:js=import { createRequire as __latteCreateRequire } from "node:module"; const require = __latteCreateRequire(import.meta.url);',
        '--external:node:*',
      ],
      { timeout: 30_000 },
    );

    const { stdout } = await execFileAsync(process.execPath, [outfile, '--version'], {
      cwd: bundleDir,
      timeout: 15_000,
    });
    expect(stdout.trim()).toBe(pkg.version);
    expect(stdout.trim()).not.toBe(FALLBACK_DAEMON_VERSION);

    const definedDir = path.join(bundleDir, 'defined');
    await fs.mkdir(definedDir, { recursive: true });
    const definedOutfile = path.join(definedDir, 'cli.mjs');
    await execFileAsync(
      'pnpm',
      [
        '--dir',
        REPO_ROOT,
        'exec',
        'esbuild',
        DAEMON_CLI_DIST,
        '--bundle',
        '--platform=node',
        '--target=node22',
        '--format=esm',
        '--define:__LATTE_DAEMON_VERSION__="9.8.7"',
        `--outfile=${definedOutfile}`,
        '--banner:js=import { createRequire as __latteCreateRequire } from "node:module"; const require = __latteCreateRequire(import.meta.url);',
        '--external:node:*',
      ],
      { timeout: 30_000 },
    );

    const { stdout: definedStdout } = await execFileAsync(process.execPath, [definedOutfile, '--version'], {
      cwd: bundleDir,
      timeout: 15_000,
    });
    expect(definedStdout.trim()).toBe('9.8.7');
  }, 45_000);
});
