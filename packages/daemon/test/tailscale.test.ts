import { describe, expect, it } from 'vitest';
import {
  detectTailscaleStatus,
  MACOS_TAILSCALE_APP_BIN,
  type TailscaleExecFn,
} from '../src/tailscale.js';

function makeEnoent(bin: string): NodeJS.ErrnoException {
  const err = new Error(`spawn ${bin} ENOENT`) as NodeJS.ErrnoException;
  err.code = 'ENOENT';
  return err;
}

describe('detectTailscaleStatus', () => {
  it('parses running Tailscale status with DNS name, 100.x IPv4, tailnet, and suggested URLs', async () => {
    const calls: Array<{ file: string; args: string[]; timeout: number }> = [];
    const exec: TailscaleExecFn = async (file, args, options) => {
      calls.push({ file, args, timeout: options.timeout });
      return {
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: {
            DNSName: 'dev-mac.tail1234.ts.net.',
            TailscaleIPs: ['fd7a:115c:a1e0::1', '100.88.12.34'],
            Online: true,
          },
          CurrentTailnet: {
            Name: 'dev-tailnet.ts.net',
            MagicDNSSuffix: 'tail1234.ts.net',
          },
        }),
        stderr: '',
      };
    };

    const status = await detectTailscaleStatus({ port: 47620, exec, platform: 'darwin' });

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      file: 'tailscale',
      args: ['status', '--json'],
      timeout: 3000,
    });
    expect(status).toEqual({
      installed: true,
      running: true,
      backendState: 'Running',
      dnsName: 'dev-mac.tail1234.ts.net',
      ip: '100.88.12.34',
      tailnetName: 'dev-tailnet.ts.net',
      suggestedHttpUrl: 'http://100.88.12.34:47620',
      suggestedHttpsUrl: 'https://dev-mac.tail1234.ts.net',
      note: 'For HTTPS via Tailscale Serve, run: tailscale serve --bg http://127.0.0.1:47620',
    });
  });

  it('falls back to /Applications/Tailscale.app/Contents/MacOS/Tailscale on macOS when tailscale is not on PATH', async () => {
    const tried: string[] = [];
    const exec: TailscaleExecFn = async (file) => {
      tried.push(file);
      if (file !== MACOS_TAILSCALE_APP_BIN) {
        throw makeEnoent(file);
      }
      return {
        stdout: JSON.stringify({
          BackendState: 'Running',
          Self: {
            DNSName: '',
            TailscaleIPs: ['100.64.5.9'],
          },
          MagicDNSSuffix: 'tail9999.ts.net',
        }),
        stderr: '',
      };
    };

    const status = await detectTailscaleStatus({ port: 48000, exec, platform: 'darwin' });

    expect(tried).toContain('tailscale');
    expect(tried).toContain(MACOS_TAILSCALE_APP_BIN);
    expect(status.installed).toBe(true);
    expect(status.running).toBe(true);
    expect(status.ip).toBe('100.64.5.9');
    expect(status.dnsName).toBeUndefined();
    expect(status.tailnetName).toBe('tail9999.ts.net');
    expect(status.suggestedHttpUrl).toBe('http://100.64.5.9:48000');
    expect(status.suggestedHttpsUrl).toBeUndefined();
  });

  it('handles stopped Tailscale daemon cleanly (both JSON stdout and non-zero exit)', async () => {
    const execJsonExit: TailscaleExecFn = async () => {
      const err = new Error('Command failed') as Error & { stdout: string; stderr: string };
      err.stdout = JSON.stringify({
        BackendState: 'Stopped',
        Self: {
          DNSName: 'dev-mac.tail1234.ts.net.',
          TailscaleIPs: ['100.88.12.34'],
        },
      });
      err.stderr = 'Tailscale is stopped.';
      throw err;
    };

    const status1 = await detectTailscaleStatus({ exec: execJsonExit, platform: 'linux' });
    expect(status1.installed).toBe(true);
    expect(status1.running).toBe(false);
    expect(status1.backendState).toBe('Stopped');
    expect(status1.suggestedHttpUrl).toBeUndefined();
    expect(status1.suggestedHttpsUrl).toBeUndefined();

    const execStderrOnly: TailscaleExecFn = async () => {
      const err = new Error('Command failed') as Error & { stdout: string; stderr: string };
      err.stdout = '';
      err.stderr = 'Tailscale is stopped.';
      throw err;
    };

    const status2 = await detectTailscaleStatus({ exec: execStderrOnly, platform: 'linux' });
    expect(status2.installed).toBe(true);
    expect(status2.running).toBe(false);
    expect(status2.backendState).toBe('Stopped');
    expect(status2.note).toContain('stopped');
  });

  it('returns installed: false when no Tailscale binary exists', async () => {
    const exec: TailscaleExecFn = async (file) => {
      throw makeEnoent(file);
    };

    const status = await detectTailscaleStatus({ exec, platform: 'darwin' });
    expect(status).toEqual({
      installed: false,
      running: false,
      note: 'Tailscale CLI is not installed.',
    });
  });
});
