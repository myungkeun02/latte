#!/usr/bin/env node
/**
 * `ax-devstudio` CLI — Standalone local daemon, pairing QR generator, headless devnode, and environment doctor.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command } from 'commander';
import QRCode from 'qrcode';
import {
  AttentionStore,
  createNodeToken,
  DevHub,
  DEVNODE_PORT,
  DevProjectStore,
  LocalDevService,
  startDevNodeServer,
} from '@ax-devstudio/core';
import {
  createLatteHttpHandler,
  LatteService,
  LocalCliLlmExecutor,
} from '@ax-devstudio/latte';
import { runDoctor } from './doctor.js';
import { createHubLatteBridge } from './latte-bridge.js';
import { DevAlertMonitor, LiveActivityMonitor, RelayPushClient } from './push-delegate.js';
import { RelayTunnelClient } from './relay-client.js';
import { createDaemonServer, DEFAULT_DAEMON_PORT } from './server.js';
import {
  AppDeviceStore,
  DevOrgStore,
  LocalTelemetryStore,
  resolveDefaultHostId,
  resolveDefaultHostLabel,
  resolveStudioHome,
  type DevicePlatform,
} from './storage.js';

async function loadOrCreateSecret(file: string): Promise<string> {
  try {
    const existing = (await fs.readFile(file, 'utf8')).trim();
    if (existing.length >= 16) return existing;
  } catch {
    /* create new */
  }
  const secret = randomBytes(32).toString('base64url');
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, `${secret}\n`, { mode: 0o600 });
  return secret;
}

export function buildPairUrl(baseUrl: string, nonce: string, code: string): string {
  const u = new URL('axstudio://pair');
  u.searchParams.set('u', baseUrl.replace(/\/+$/, ''));
  u.searchParams.set('n', nonce);
  u.searchParams.set('c', code);
  return u.toString();
}

export function buildRelayPublicUrl(relayUrl: string, machineId: string): string {
  const parsed = new URL(relayUrl);
  const host = parsed.hostname.toLowerCase();
  const isIpOrLocal =
    host === 'localhost' ||
    host === '127.0.0.1' ||
    host === '::1' ||
    /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host);
  if (isIpOrLocal) {
    return `${parsed.origin}/r/${encodeURIComponent(machineId)}`;
  }
  const safeId = machineId.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  const portSuffix = parsed.port ? `:${parsed.port}` : '';
  return `${parsed.protocol}//${safeId}.${host}${portSuffix}`;
}

export function createCli(): Command {
  const program = new Command();
  program
    .name('ax-devstudio')
    .description('Open-source multi-AI coding orchestration daemon & CLI')
    .version('0.1.0');

  /* ----------------------------- serve ---------------------------------- */
  program
    .command('serve')
    .description('Start the local AX Dev Studio daemon (HTTP + SSE + PTY WebSocket + optional Cloud Relay)')
    .option('-p, --port <number>', 'Port to listen on', String(DEFAULT_DAEMON_PORT))
    .option('--host <ip>', 'Bind address', '127.0.0.1')
    .option('--relay <url>', 'Optional Cloud Relay URL (e.g. https://relay.example.com)')
    .option('--machine-id <id>', 'Machine ID for Cloud Relay tunnel')
    .option('--machine-secret <secret>', 'Machine secret for Cloud Relay tunnel (defaults to AX_RELAY_SECRET or ~/.ax-devstudio/relay.secret)')
    .option('--public-url <url>', 'Public base URL returned during pairing')
    .option('--host-id <id>', 'Local host identifier (defaults to sanitized hostname)')
    .option('--home <dir>', 'Data directory (defaults to AX_STUDIO_HOME or ~/.ax-devstudio)')
    .action(async (opts: {
      port: string;
      host: string;
      relay?: string;
      machineId?: string;
      machineSecret?: string;
      publicUrl?: string;
      hostId?: string;
      home?: string;
    }) => {
      const port = Number(opts.port) || DEFAULT_DAEMON_PORT;
      const axHome = resolveStudioHome(opts.home);
      const userHome = os.homedir();
      const hostId = resolveDefaultHostId(opts.hostId);
      const hostLabel = resolveDefaultHostLabel();

      const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
      const devOrg = new DevOrgStore(path.join(axHome, 'dev-studio', 'organize.json'));
      const telemetry = new LocalTelemetryStore(path.join(axHome, 'telemetry.db'));
      const projectStore = new DevProjectStore(path.join(axHome, 'dev-studio', 'projects.json'), { seedIfMissing: false });
      const attentionStore = new AttentionStore(path.join(axHome, 'dev-studio', 'attention-state.json'));
      const localToken = await loadOrCreateSecret(path.join(axHome, 'local.token'));

      const localService = new LocalDevService({
        axHome,
        userHome,
        hostId,
        projectStore,
        onRateLimit: (r) => telemetry.recordRateLimit(r),
        onTurnUsage: (ev) => telemetry.recordLlmCall(ev),
        archivedSessions: async () => new Set((await devOrg.read()).archived),
      });

      const hub = new DevHub({
        local: localService,
        localLabel: hostLabel,
        attentionStore,
        projectStore,
        onRateLimit: (r) => telemetry.recordRateLimit(r),
        archivedSessions: async () => new Set((await devOrg.read()).archived),
        audit: async (kind, ref, detail) => {
          telemetry.recordAudit('hub', kind, ref, detail);
        },
      });

      const relayUrl = opts.relay?.trim() || process.env.AX_RELAY_URL?.trim();
      const machineId = opts.machineId?.trim() || process.env.AX_MACHINE_ID?.trim() || hostId;
      const machineSecret = relayUrl
        ? (opts.machineSecret?.trim() || process.env.AX_RELAY_SECRET?.trim() || (await loadOrCreateSecret(path.join(axHome, 'relay.secret'))))
        : undefined;

      let tunnel: RelayTunnelClient | undefined;
      const publicUrl =
        opts.publicUrl?.trim() ||
        (relayUrl ? buildRelayPublicUrl(relayUrl, machineId) : `http://${opts.host}:${port}`);

      const latteBridge = createHubLatteBridge({
        hub,
        telemetry,
        projectStore,
        localHostId: hostId,
        userHome,
      });
      const latteService = new LatteService({
        dataDir: axHome,
        bridge: latteBridge,
        llm: new LocalCliLlmExecutor(),
      });
      latteService.start();
      const latteRouter = createLatteHttpHandler(latteService);

      let daemonServer!: ReturnType<typeof createDaemonServer>;
      const push = new RelayPushClient({
        relayUrl,
        machineId,
        machineSecret,
        devices,
        onLog: (line) => console.log(line),
      });
      const activity = new LiveActivityMonitor({
        hub,
        devices,
        push,
        file: path.join(axHome, 'activities.json'),
      });

      daemonServer = createDaemonServer({
        host: opts.host,
        port,
        hub,
        devices,
        devOrg,
        telemetry,
        localToken,
        publicUrl,
        userHome,
        push,
        activity,
        latteRouter,
        onLog: (line) => console.log(line),
      });

      const addr = await daemonServer.listen(port, opts.host);
      console.log(`[ax-devstudio] listening on http://${addr.address}:${addr.port} (hostId=${hostId}, home=${axHome})`);

      const alerts = new DevAlertMonitor({
        hub,
        devices,
        push,
        hasActiveStream: (deviceId) => daemonServer.hasActiveStream(deviceId),
      });
      alerts.start();

      if (relayUrl && machineSecret) {
        tunnel = new RelayTunnelClient({
          relayUrl,
          machineId,
          machineSecret,
          localPort: addr.port,
          localHost: addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address,
          onLog: (line) => console.log(line),
        });
        push.setTunnel(tunnel);
        tunnel.start();
      }

      const shutdown = async () => {
        console.log('\n[ax-devstudio] shutting down...');
        alerts.stop();
        activity.stop();
        latteService.stop();
        if (tunnel) await tunnel.stop();
        await daemonServer.close();
        telemetry.close();
        process.exit(0);
      };
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
    });

  /* ------------------------------ pair ---------------------------------- */
  program
    .command('pair')
    .description('Generate a single-use 6-digit pairing link & QR code for iPhone / iPad / Mac app')
    .option('--relay <url>', 'Public or Cloud Relay base URL (e.g. https://m.relay.example.com)')
    .option('--port <number>', 'Local daemon port when not using a relay', String(DEFAULT_DAEMON_PORT))
    .option('--name <deviceName>', 'Device display name', 'Apple Device')
    .option('--platform <platform>', 'Device platform (ios | macos | android)', 'ios')
    .option('--home <dir>', 'Data directory (defaults to AX_STUDIO_HOME or ~/.ax-devstudio)')
    .option('--json', 'Output pairing details as JSON')
    .action(async (opts: {
      relay?: string;
      port: string;
      name: string;
      platform: string;
      home?: string;
      json?: boolean;
    }) => {
      const axHome = resolveStudioHome(opts.home);
      const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
      const platform: DevicePlatform =
        opts.platform === 'macos' || opts.platform === 'android' ? opts.platform : 'ios';
      const pairing = await devices.createPairing({ name: opts.name, platform });
      const port = Number(opts.port) || DEFAULT_DAEMON_PORT;
      const baseUrl = opts.relay?.trim() || `http://127.0.0.1:${port}`;
      const pairUrl = buildPairUrl(baseUrl, pairing.nonce, pairing.code);

      if (opts.json) {
        console.log(JSON.stringify({ ok: true, pairUrl, baseUrl, ...pairing }, null, 2));
        return;
      }

      const qr = await QRCode.toString(pairUrl, { type: 'terminal', small: true });
      console.log(qr);
      console.log(`Pairing URL : ${pairUrl}`);
      console.log(`6-Digit Code: ${pairing.code}`);
      console.log(`Expires At  : ${pairing.expiresAt}`);
    });

  /* ---------------------------- devnode --------------------------------- */
  const devnode = program.command('devnode').description('Run or pair a headless remote Dev Studio node');

  devnode
    .command('serve')
    .description('Start a headless remote Dev Studio node server')
    .option('-p, --port <number>', 'Port to listen on', String(DEVNODE_PORT))
    .option('--host-id <id>', 'Host identifier (defaults to sanitized hostname)')
    .option('--home <dir>', 'Data directory (defaults to AX_STUDIO_HOME or ~/.ax-devstudio)')
    .action(async (opts: { port: string; hostId?: string; home?: string }) => {
      const axHome = resolveStudioHome(opts.home);
      const userHome = os.homedir();
      const hostId = resolveDefaultHostId(opts.hostId);
      const port = Number(opts.port) || DEVNODE_PORT;
      const service = new LocalDevService({ axHome, userHome, hostId });
      const started = await startDevNodeServer({ backend: service, axHome, port });
      console.log(`[ax-devstudio devnode] listening on port ${started.port} (hostId=${hostId})`);
      const shutdown = async () => {
        await started.close();
        process.exit(0);
      };
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
    });

  devnode
    .command('pair')
    .description('Create or rotate the Bearer token for a headless remote Dev Studio node')
    .option('--home <dir>', 'Data directory (defaults to AX_STUDIO_HOME or ~/.ax-devstudio)')
    .action(async (opts: { home?: string }) => {
      const axHome = resolveStudioHome(opts.home);
      const token = await createNodeToken(axHome);
      console.log(`DevNode Bearer Token (shown once):\n${token}`);
    });

  /* ----------------------------- doctor --------------------------------- */
  program
    .command('doctor')
    .description('Detect installed AI coding CLIs, logins, and local sessions')
    .option('--json', 'Output structured JSON (for Mac app onboarding)')
    .option('--no-scan', 'Skip scanning local sessions and repos')
    .option('--home <dir>', 'Data directory (defaults to AX_STUDIO_HOME or ~/.ax-devstudio)')
    .action(async (opts: { json?: boolean; scan?: boolean; home?: string }) => {
      const report = await runDoctor({ axHome: opts.home, scanSessions: opts.scan !== false });
      if (opts.json) {
        console.log(JSON.stringify(report, null, 2));
        return;
      }
      console.log(`AX Dev Studio Doctor (${report.hostname} · ${report.platform}/${report.arch} · Node ${report.nodeVersion})`);
      console.log(`Home: ${report.studioHome}\n`);
      console.log('Detected CLIs:');
      for (const t of report.tools) {
        const mark = t.installed ? '✓' : '✗';
        const login = t.loggedIn !== undefined ? (t.loggedIn ? ' [logged in]' : ' [not logged in]') : '';
        console.log(`  ${mark} ${t.name.padEnd(10)} ${t.installed ? (t.version ?? t.bin) : 'not found'}${login}`);
      }
      console.log(`\nLocal Repos: ${report.repos.total}, Local Sessions: ${report.sessions.total}`);
    });

  return program;
}

const isMain = process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('cli.js'));
const isTsMain = process.argv[1] && path.resolve(process.argv[1]).endsWith(path.join('cli.ts'));
if (isMain || isTsMain) {
  createCli().parseAsync(process.argv).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
