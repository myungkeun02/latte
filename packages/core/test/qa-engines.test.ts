import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  bootSimulator,
  captureSimulatorScreenshot,
  checkDomSelector,
  detectBrowserEngines,
  extractHtmlTitle,
  isValidBundleId,
  launchSimulatorApp,
  listSimulators,
  openSimulatorUrl,
  parsePngDimensions,
  parseSimctlDevices,
  runBrowserQa,
  validateBrowserQaUrl,
  validateSimulatorUrl,
} from '../src/index.js';

const tmpDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

/** Builds a minimal valid 24-byte PNG header buffer with exact width/height for IHDR parsing tests. */
function fakePngBuffer(width: number, height: number): Buffer {
  const buf = Buffer.alloc(32);
  // PNG magic
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR length (13) + type 'IHDR'
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Built-in iOS Simulator Control Engine', () => {
  const sampleDevicesJson = JSON.stringify({
    devices: {
      'com.apple.CoreSimulator.SimRuntime.iOS-18-5': [
        {
          udid: '11111111-1111-4111-8111-111111111111',
          name: 'iPhone 16 Pro',
          state: 'Shutdown',
          isAvailable: true,
        },
        {
          udid: '22222222-2222-4222-8222-222222222222',
          name: 'Unavailable Phone',
          state: 'Shutdown',
          isAvailable: false,
        },
      ],
      'com.apple.CoreSimulator.SimRuntime.iOS-26-0': [
        {
          udid: '33333333-3333-4333-8333-333333333333',
          name: 'iPhone 17 Pro',
          state: 'Shutdown',
          isAvailable: true,
        },
        {
          udid: '44444444-4444-4444-8444-444444444444',
          name: 'iPad Pro 13-inch',
          state: 'Booted',
          isAvailable: true,
        },
      ],
    },
  });

  it('parses and sorts simctl available devices cleanly and degrades gracefully off macOS', async () => {
    const parsed = parseSimctlDevices(sampleDevicesJson);
    expect(parsed.map((d) => d.name)).toEqual(['iPad Pro 13-inch', 'iPhone 17 Pro', 'iPhone 16 Pro']);
    expect(parsed[0]?.state).toBe('Booted');
    expect(parsed[1]?.runtime).toBe('iOS 26.0');

    const linuxRes = await listSimulators({ platform: 'linux' });
    expect(linuxRes.available).toBe(false);
    expect(linuxRes.error).toContain('unavailable');

    const darwinRes = await listSimulators({
      platform: 'darwin',
      exec: async () => ({ stdout: sampleDevicesJson, stderr: '' }),
    });
    expect(darwinRes.available).toBe(true);
    expect(darwinRes.devices).toHaveLength(3);
    expect(darwinRes.booted).toHaveLength(1);
  });

  it('boots best available iPhone simulator, handles already-booted state, and captures PNG screenshots', async () => {
    const calls: Array<{ bin: string; args: readonly string[] }> = [];
    const bootRes = await bootSimulator(undefined, {
      platform: 'darwin',
      openApp: true,
      exec: async (bin, args) => {
        calls.push({ bin, args });
        if (args.includes('list')) return { stdout: sampleDevicesJson, stderr: '' };
        if (args.includes('boot')) {
          throw Object.assign(new Error('boot failed'), { stderr: 'Unable to boot device in current state: Booted' });
        }
        return { stdout: '', stderr: '' };
      },
    });
    expect(bootRes.ok).toBe(true);
    expect(bootRes.udid).toBe('33333333-3333-4333-8333-333333333333');
    expect(bootRes.name).toBe('iPhone 17 Pro');
    expect(bootRes.alreadyBooted).toBe(true);
    expect(bootRes.openedApp).toBe(true);
    expect(calls.some((c) => c.bin === 'open' && c.args.includes('Simulator'))).toBe(true);

    // Invalid UDID rejected before exec
    const badBoot = await bootSimulator('not-a-uuid', { platform: 'darwin' });
    expect(badBoot.ok).toBe(false);

    // Screenshot capture parses PNG dimensions & saves/cleans up cleanly
    const dir = await makeTempDir('ax-sim-shot-');
    const savedPath = path.join(dir, 'screen.png');
    const shotRes = await captureSimulatorScreenshot('booted', {
      platform: 'darwin',
      savePath: savedPath,
      exec: async (_bin, args) => {
        const outPath = args[args.length - 1]!;
        await fs.writeFile(outPath, fakePngBuffer(1179, 2556));
        return { stdout: '', stderr: '' };
      },
    });
    expect(shotRes.ok).toBe(true);
    expect(shotRes.mimeType).toBe('image/png');
    expect(shotRes.width).toBe(1179);
    expect(shotRes.height).toBe(2556);
    expect(shotRes.path).toBe(savedPath);
    expect(shotRes.base64).toBeTruthy();
    expect(parsePngDimensions(Buffer.from(shotRes.base64!, 'base64'))).toEqual({ width: 1179, height: 2556 });
  });

  it('validates simulator URLs and bundle identifiers strictly', async () => {
    expect(validateSimulatorUrl('https://example.com/app').ok).toBe(true);
    expect(validateSimulatorUrl('axstudio://pair?c=123456').ok).toBe(true);
    expect(validateSimulatorUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateSimulatorUrl('file:///etc/passwd').ok).toBe(false);
    expect(validateSimulatorUrl('-invalid').ok).toBe(false);

    expect(isValidBundleId('dev.axstudio.app')).toBe(true);
    expect(isValidBundleId('not_a_bundle')).toBe(false);
    expect(isValidBundleId('com.example.app;rm -rf /')).toBe(false);

    const openOk = await openSimulatorUrl('https://localhost:3000/dashboard', 'booted', {
      platform: 'darwin',
      exec: async (_bin, args) => {
        expect(args).toEqual(['simctl', 'openurl', 'booted', 'https://localhost:3000/dashboard']);
        return { stdout: '', stderr: '' };
      },
    });
    expect(openOk.ok).toBe(true);

    const launchOk = await launchSimulatorApp('dev.axstudio.app', 'booted', {
      platform: 'darwin',
      exec: async (_bin, args) => {
        expect(args).toEqual(['simctl', 'launch', 'booted', 'dev.axstudio.app']);
        return { stdout: 'dev.axstudio.app: 4242\n', stderr: '' };
      },
    });
    expect(launchOk.ok).toBe(true);
  });
});

describe('Built-in Chromium Browser Testing + aside CLI Integration', () => {
  it('validates strictly http(s) URLs and detects aside, system Chrome, and Playwright Chromium', () => {
    expect(validateBrowserQaUrl('http://127.0.0.1:3000/home').ok).toBe(true);
    expect(validateBrowserQaUrl('https://example.com/docs').ok).toBe(true);
    expect(validateBrowserQaUrl('file:///etc/passwd').ok).toBe(false);
    expect(validateBrowserQaUrl('javascript:alert(1)').ok).toBe(false);
    expect(validateBrowserQaUrl('data:text/html,hi').ok).toBe(false);
    expect(validateBrowserQaUrl('not a url').ok).toBe(false);

    const asideOnly = detectBrowserEngines({
      platform: 'darwin',
      userHome: '/Users/alice',
      pathEnv: '/Users/alice/.local/bin',
      isExecutable: (p) => p === '/Users/alice/.local/bin/aside',
      readDir: () => [],
    });
    expect(asideOnly.available).toBe(true);
    expect(asideOnly.preferredEngine).toBe('aside');
    expect(asideOnly.aside).toEqual({ installed: true, path: '/Users/alice/.local/bin/aside' });
    expect(asideOnly.chromium.installed).toBe(false);

    const chromeOnly = detectBrowserEngines({
      platform: 'darwin',
      userHome: '/Users/alice',
      pathEnv: '',
      isExecutable: (p) => p === '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      readDir: () => [],
    });
    expect(chromeOnly.available).toBe(true);
    expect(chromeOnly.preferredEngine).toBe('chromium');
    expect(chromeOnly.chromium).toEqual({
      installed: true,
      path: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      source: 'system',
    });

    const playwrightOnly = detectBrowserEngines({
      platform: 'linux',
      userHome: '/home/alice',
      pathEnv: '',
      isExecutable: (p) => p === '/home/alice/.cache/ms-playwright/chromium-1200/chrome-linux/chrome',
      readDir: (d) => (d === '/home/alice/.cache/ms-playwright' ? ['chromium-1200'] : []),
    });
    expect(playwrightOnly.available).toBe(true);
    expect(playwrightOnly.playwrightInstalled).toBe(true);
    expect(playwrightOnly.chromium.source).toBe('playwright');
  });

  it('verifies DOM title, selectors, and headless Chromium screenshot capture (with aside fallback)', async () => {
    const html = '<html><head><title>AX Studio Dashboard</title></head><body><main id="app" class="shell dark"><h1 data-testid="hero">Welcome</h1></main></body></html>';
    expect(extractHtmlTitle(html)).toBe('AX Studio Dashboard');
    expect(checkDomSelector(html, '#app')).toBe(true);
    expect(checkDomSelector(html, 'main.shell')).toBe(true);
    expect(checkDomSelector(html, 'h1[data-testid="hero"]')).toBe(true);
    expect(checkDomSelector(html, '#missing-node')).toBe(false);

    const dir = await makeTempDir('ax-browser-qa-');
    const outPng = path.join(dir, 'page.png');
    const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

    const res = await runBrowserQa(
      {
        url: 'http://127.0.0.1:3000',
        screenshotPath: outPng,
        waitMs: 500,
        checkSelector: 'main#app',
        engine: 'auto',
      },
      {
        platform: 'darwin',
        userHome: dir,
        pathEnv: '',
        isExecutable: (p) => p === chromePath || p === path.join(dir, '.local', 'bin', 'aside'),
        readDir: () => [],
        exec: async (bin, args) => {
          if (bin.endsWith('aside')) {
            throw new Error('aside not signed in');
          }
          const shotArg = args.find((a) => a.startsWith('--screenshot='));
          if (shotArg) {
            await fs.writeFile(shotArg.slice('--screenshot='.length), fakePngBuffer(1280, 800));
            return { stdout: '', stderr: '' };
          }
          if (args.includes('--dump-dom')) {
            return { stdout: html, stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      },
    );

    expect(res.ok).toBe(true);
    expect(res.engine).toBe('chromium');
    expect(res.title).toBe('AX Studio Dashboard');
    expect(res.selectorMatched).toBe(true);
    expect(res.width).toBe(1280);
    expect(res.height).toBe(800);
    expect(res.screenshotPath).toBe(outPng);
    expect(res.screenshotBase64).toBeTruthy();
  });
});
