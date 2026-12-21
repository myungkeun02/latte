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
  MODEL_CATALOG_TTL_MS,
  refreshLiveModelCatalog,
  startDevNodeServer,
} from '@ax-devstudio/core';
import {
  createLatteHttpHandler,
  LatteService,
  LocalCliLlmExecutor,
} from '@ax-devstudio/latte';
import {
  checkCliUpdates,
  MANAGED_CLI_IDS,
  updateAllCliTools,
  updateCliTool,
  type ManagedCliId,
} from './cli-updater.js';
import { runDoctor } from './doctor.js';
import { createHubLatteBridge } from './latte-bridge.js';
import { DevAlertMonitor, LiveActivityMonitor, RelayPushClient } from './push-delegate.js';
import { registerMachine, RelayTunnelClient } from './relay-client.js';
import { createDaemonServer, DEFAULT_DAEMON_PORT } from './server.js';
import {
  AppDeviceStore,
  DaemonSettingsStore,
  DevOrgStore,
  generateDefaultMachineId,
  loadRelayCredentials,
  LocalTelemetryStore,
  normalizeRelayUrl,
  parseWorkspaceRoots,
  resolveDefaultHostId,
  resolveDefaultHostLabel,
  resolveStudioHome,
  saveRelayCredentials,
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

export interface ResolveRelayServeCredentialsInput {
  axHome: string;
  relayUrl?: string;
  explicitMachineId?: string;
  explicitSecret?: string;
  registrationToken?: string;
  hostLabel?: string;
  registerFn?: typeof registerMachine;
  onLog?: (line: string) => void;
  onError?: (line: string) => void;
}

export interface ResolveRelayServeCredentialsResult {
  machineId: string;
  machineSecret?: string;
}

export async function resolveRelayServeCredentials(
  input: ResolveRelayServeCredentialsInput,
): Promise<ResolveRelayServeCredentialsResult> {
  const explicitMachineId = input.explicitMachineId?.trim() || undefined;
  const explicitSecret = input.explicitSecret?.trim() || undefined;

  if (!input.relayUrl) {
    return {
      machineId: explicitMachineId || generateDefaultMachineId(),
      machineSecret: explicitSecret,
    };
  }

  const relayUrl = normalizeRelayUrl(input.relayUrl);
  // Always load saved relay.json FIRST when relayUrl is configured
  const saved = await loadRelayCredentials(input.axHome);
  const savedForRelay = saved && saved.relayUrl === relayUrl ? saved : undefined;

  if (explicitSecret) {
    if (explicitMachineId) {
      return { machineId: explicitMachineId, machineSecret: explicitSecret };
    }
    if (savedForRelay) {
      return { machineId: savedForRelay.machineId, machineSecret: explicitSecret };
    }
    throw new Error('Error: --machine-secret requires --machine-id (or an existing relay.json registration)');
  }

  if (savedForRelay && (!explicitMachineId || savedForRelay.machineId === explicitMachineId)) {
    return {
      machineId: savedForRelay.machineId,
      machineSecret: savedForRelay.machineSecret,
    };
  }

  const candidateId = explicitMachineId || generateDefaultMachineId();
  try {
    const regFn = input.registerFn ?? registerMachine;
    const reg = await regFn({
      relayUrl,
      machineId: candidateId,
      registrationToken: input.registrationToken?.trim() || undefined,
      label: input.hostLabel,
    });
    await saveRelayCredentials(input.axHome, {
      relayUrl,
      machineId: reg.machineId,
      machineSecret: reg.machineSecret,
      registeredAt: new Date().toISOString(),
    });
    input.onLog?.(
      `[relay] registered machine ${reg.machineId} with ${relayUrl} (saved to ${path.join(input.axHome, 'relay.json')})`,
    );
    return { machineId: reg.machineId, machineSecret: reg.machineSecret };
  } catch (err) {
    input.onError?.(
      `[relay] automatic registration failed: ${err instanceof Error ? err.message : String(err)}. ` +
        `Run 'ax-devstudio relay register --relay ${relayUrl}' to register this machine.`,
    );
    return { machineId: candidateId, machineSecret: undefined };
  }
}

export async function resolvePairBaseUrl(input: {
  axHome: string;
  relay?: string;
  machineId?: string;
  port?: number;
  env?: NodeJS.ProcessEnv;
}): Promise<string> {
  const port = input.port || DEFAULT_DAEMON_PORT;
  const rawRelay = input.relay?.trim();
  if (!rawRelay) {
    return `http://127.0.0.1:${port}`;
  }
  const relayUrl = normalizeRelayUrl(rawRelay);
  const env = input.env ?? process.env;
  const explicitMachineId = input.machineId?.trim() || env.AX_MACHINE_ID?.trim() || undefined;
  const saved = await loadRelayCredentials(input.axHome);
  const savedMachineId = saved && saved.relayUrl === relayUrl ? saved.machineId : undefined;
  const effectiveMachineId = explicitMachineId || savedMachineId;
  if (effectiveMachineId) {
    return buildRelayPublicUrl(relayUrl, effectiveMachineId).replace(/\/+$/, '');
  }
  return relayUrl;
}

async function runWithDeadline(fn: () => Promise<void>, deadlineMs = 5_000): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      fn(),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, deadlineMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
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
    .option('--machine-secret <secret>', 'Machine secret for Cloud Relay tunnel (defaults to AX_RELAY_SECRET or ~/.ax-devstudio/relay.json)')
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
      const baseExtraRoots = parseWorkspaceRoots(process.env.AX_WORKSPACE_ROOTS, userHome);
      const extraRoots = [...baseExtraRoots];

      const cliOrEnvRelay = opts.relay?.trim() || process.env.AX_RELAY_URL?.trim();
      const defaultRelayUrl = cliOrEnvRelay ? normalizeRelayUrl(cliOrEnvRelay) : undefined;
      const explicitMachineId = opts.machineId?.trim() || process.env.AX_MACHINE_ID?.trim();
      const explicitSecret = opts.machineSecret?.trim() || process.env.AX_RELAY_SECRET?.trim();

      const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
      const devOrg = new DevOrgStore(path.join(axHome, 'dev-studio', 'organize.json'));
      const telemetry = new LocalTelemetryStore(path.join(axHome, 'telemetry.db'));
      const settings = new DaemonSettingsStore({
        file: path.join(axHome, 'settings.json'),
        defaultRelayUrl,
      });
      const initialSettings = await settings.read();

      const applyWorkspaceRoot = (workspaceRoot?: string) => {
        const next = [...baseExtraRoots];
        if (workspaceRoot) {
          const expanded =
            workspaceRoot === '~'
              ? userHome
              : workspaceRoot.startsWith('~/')
                ? path.join(userHome, workspaceRoot.slice(2))
                : workspaceRoot;
          const resolved = path.resolve(expanded);
          if (!next.includes(resolved)) next.push(resolved);
        }
        extraRoots.splice(0, extraRoots.length, ...next);
      };
      applyWorkspaceRoot(initialSettings.workspaceRoot);

      let activeRelayUrl = defaultRelayUrl ?? (initialSettings.relayUrl ? normalizeRelayUrl(initialSettings.relayUrl) : undefined);
      let { machineId, machineSecret } = await resolveRelayServeCredentials({
        axHome,
        relayUrl: activeRelayUrl,
        explicitMachineId,
        explicitSecret,
        registrationToken: process.env.AX_RELAY_REG_TOKEN?.trim(),
        hostLabel,
        onLog: (line) => console.log(line),
        onError: (line) => console.error(line),
      });

      const projectStore = new DevProjectStore(path.join(axHome, 'dev-studio', 'projects.json'), { seedIfMissing: false });
      const attentionStore = new AttentionStore(path.join(axHome, 'dev-studio', 'attention-state.json'));
      const localToken = await loadOrCreateSecret(path.join(axHome, 'local.token'));

      const localService = new LocalDevService({
        axHome,
        userHome,
        hostId,
        extraRoots,
        projectStore,
        onRateLimit: (r) => telemetry.recordRateLimit(r),
        onTurnUsage: (ev) => telemetry.recordLlmCall(ev),
        archivedSessions: async () => new Set((await devOrg.read()).archived),
        resolveImageConfig: async () => {
          const s = await settings.read();
          return {
            ...(s.geminiApiKey ? { apiKey: s.geminiApiKey } : {}),
            ...(s.imageModel ? { model: s.imageModel } : {}),
          };
        },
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

      let tunnel: RelayTunnelClient | undefined;
      const computePublicUrl = (rUrl?: string, mId?: string) =>
        opts.publicUrl?.trim() ||
        (rUrl && mId ? buildRelayPublicUrl(rUrl, mId) : `http://${opts.host}:${port}`);
      let activePublicUrl = computePublicUrl(activeRelayUrl, machineId);

      const latteBridge = createHubLatteBridge({
        hub,
        telemetry,
        projectStore,
        localHostId: hostId,
        userHome,
        extraRoots,
      });
      const latteService = new LatteService({
        dataDir: axHome,
        bridge: latteBridge,
        llm: new LocalCliLlmExecutor({
          resolveCwd: async () => (await projectStore.read())[0]?.primaryRepo,
        }),
      });
      latteService.start();
      const latteRouter = createLatteHttpHandler(latteService);

      let daemonServer!: ReturnType<typeof createDaemonServer>;
      const getNotificationPrefs = () => {
        const s = settings.current();
        return {
          notifyChat: s.notifyChat,
          notifyApprovals: s.notifyApprovals,
          notifySessionDone: s.notifySessionDone,
        };
      };
      const push = new RelayPushClient({
        relayUrl: activeRelayUrl,
        machineId,
        machineSecret,
        devices,
        getNotificationPrefs,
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
        settings,
        localToken,
        publicUrl: activePublicUrl,
        userHome,
        extraRoots,
        push,
        activity,
        latteRouter,
        getLastSeq: () => latteService.store.getLatestSeq(),
        getRelayStatus: () => ({
          ...(activeRelayUrl ? { relayUrl: activeRelayUrl } : {}),
          publicUrl: activePublicUrl,
          connected: Boolean(tunnel?.isConnected),
          ...(activeRelayUrl && machineId ? { machineId } : {}),
        }),
        onLog: (line) => console.log(line),
      });

      const addr = await daemonServer.listen(port, opts.host);
      console.log(`[ax-devstudio] listening on http://${addr.address}:${addr.port} (hostId=${hostId}, home=${axHome})`);

      // Non-blocking background live model catalog probe on startup + 10-minute refresh cycle
      void refreshLiveModelCatalog({ userHome }).catch(() => undefined);
      const modelCatalogTimer = setInterval(() => {
        void refreshLiveModelCatalog({ userHome, force: true }).catch(() => undefined);
      }, MODEL_CATALOG_TTL_MS);
      modelCatalogTimer.unref?.();

      const alerts = new DevAlertMonitor({
        hub,
        devices,
        push,
        hasActiveStream: (deviceId) => daemonServer.hasActiveStream(deviceId),
        getNotificationPrefs,
      });
      alerts.start();

      const localTargetHost = addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
      const startTunnelIfReady = () => {
        if (activeRelayUrl && machineSecret) {
          tunnel = new RelayTunnelClient({
            relayUrl: activeRelayUrl,
            machineId,
            machineSecret,
            localPort: addr.port,
            localHost: localTargetHost,
            onLog: (line) => console.log(line),
          });
          push.setTunnel(tunnel);
          tunnel.start();
        }
      };
      startTunnelIfReady();

      let relayReconcileChain: Promise<void> = Promise.resolve();
      const offSettings = settings.onChange((next) => {
        applyWorkspaceRoot(next.workspaceRoot);
        const nextRelay = next.relayUrl ? normalizeRelayUrl(next.relayUrl) : undefined;
        if (nextRelay !== activeRelayUrl) {
          relayReconcileChain = relayReconcileChain
            .catch(() => undefined)
            .then(async () => {
              if (tunnel) {
                const prev = tunnel;
                tunnel = undefined;
                push.setTunnel(undefined);
                await prev.stop().catch(() => undefined);
              }
              activeRelayUrl = nextRelay;
              const creds = await resolveRelayServeCredentials({
                axHome,
                relayUrl: activeRelayUrl,
                explicitMachineId,
                explicitSecret,
                registrationToken: process.env.AX_RELAY_REG_TOKEN?.trim(),
                hostLabel,
                onLog: (line) => console.log(line),
                onError: (line) => console.error(line),
              });
              machineId = creds.machineId;
              machineSecret = creds.machineSecret;
              activePublicUrl = computePublicUrl(activeRelayUrl, machineId);
              push.setRelayConfig({ relayUrl: activeRelayUrl, machineId, machineSecret });
              startTunnelIfReady();
            });
        }
      });

      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        console.log('\n[ax-devstudio] shutting down...');
        await runWithDeadline(async () => {
          clearInterval(modelCatalogTimer);
          offSettings();
          alerts.stop();
          activity.stop();
          try {
            await Promise.resolve(latteService.stop());
          } catch {
            /* ignore */
          }
          if (tunnel) {
            await tunnel.stop().catch(() => undefined);
          }
          await daemonServer.close().catch(() => undefined);
          await Promise.resolve((hub as { close?: () => Promise<void> | void }).close?.()).catch(() => undefined);
          await Promise.resolve((localService as { close?: () => Promise<void> | void }).close?.()).catch(() => undefined);
          telemetry.close();
        }, 5_000);
        process.exit(0);
      };
      process.once('SIGINT', () => void shutdown());
      process.once('SIGTERM', () => void shutdown());
    });

  /* ------------------------------ pair ---------------------------------- */
  program
    .command('pair')
    .description('Generate a single-use 6-digit pairing link & QR code for iPhone / iPad / Mac app')
    .option('--relay <url>', 'Public or Cloud Relay base URL (e.g. https://relay.example.com)')
    .option('--machine-id <id>', 'Machine ID for Cloud Relay URL (defaults to AX_MACHINE_ID or saved ~/.ax-devstudio/relay.json)')
    .option('--port <number>', 'Local daemon port when not using a relay', String(DEFAULT_DAEMON_PORT))
    .option('--name <deviceName>', 'Device display name', 'Apple Device')
    .option('--platform <platform>', 'Device platform (ios | macos | android)', 'ios')
    .option('--home <dir>', 'Data directory (defaults to AX_STUDIO_HOME or ~/.ax-devstudio)')
    .option('--json', 'Output pairing details as JSON')
    .action(async (opts: {
      relay?: string;
      machineId?: string;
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
      const port = Number(opts.port) || DEFAULT_DAEMON_PORT;
      const baseUrl = await resolvePairBaseUrl({
        axHome,
        relay: opts.relay,
        machineId: opts.machineId,
        port,
      });
      const pairing = await devices.createPairing({ name: opts.name, platform, baseUrl });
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

  /* ------------------------------ relay --------------------------------- */
  const relay = program.command('relay').description('Manage Cloud Relay machine registration & credentials');

  relay
    .command('register')
    .description('Register this machine with a Cloud Relay server and save credentials to ~/.ax-devstudio/relay.json')
    .requiredOption('--relay <url>', 'Cloud Relay URL (e.g. https://relay.example.com)')
    .option('--machine-id <id>', 'Preferred machine ID (defaults to <hostname>-<random4>)')
    .option('--token <regToken>', 'Relay registration token (defaults to AX_RELAY_REG_TOKEN)')
    .option('--label <label>', 'Human-friendly machine label')
    .option('--home <dir>', 'Data directory (defaults to AX_STUDIO_HOME or ~/.ax-devstudio)')
    .option('--json', 'Output registration details as JSON')
    .action(async (opts: {
      relay: string;
      machineId?: string;
      token?: string;
      label?: string;
      home?: string;
      json?: boolean;
    }) => {
      const axHome = resolveStudioHome(opts.home);
      const relayUrl = normalizeRelayUrl(opts.relay);
      const machineId = opts.machineId?.trim() || generateDefaultMachineId();
      const registrationToken = opts.token?.trim() || process.env.AX_RELAY_REG_TOKEN?.trim();
      const label = opts.label?.trim() || resolveDefaultHostLabel();
      const reg = await registerMachine({ relayUrl, machineId, registrationToken, label });
      const savedFile = await saveRelayCredentials(axHome, {
        relayUrl,
        machineId: reg.machineId,
        machineSecret: reg.machineSecret,
        registeredAt: new Date().toISOString(),
      });
      const publicUrl = reg.relayUrl ?? buildRelayPublicUrl(relayUrl, reg.machineId);
      if (opts.json) {
        console.log(
          JSON.stringify(
            { ok: true, relayUrl, machineId: reg.machineId, publicUrl, credentialsFile: savedFile },
            null,
            2,
          ),
        );
        return;
      }
      console.log(`Registered machine "${reg.machineId}" with ${relayUrl}`);
      console.log(`Public URL  : ${publicUrl}`);
      console.log(`Credentials : ${savedFile} (mode 0600)`);
      console.log(`Next step   : ax-devstudio serve --relay ${relayUrl}`);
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
      const extraRoots = parseWorkspaceRoots(process.env.AX_WORKSPACE_ROOTS, userHome);
      const port = Number(opts.port) || DEVNODE_PORT;
      const service = new LocalDevService({ axHome, userHome, hostId, extraRoots });
      const started = await startDevNodeServer({ backend: service, axHome, port });
      console.log(`[ax-devstudio devnode] listening on port ${started.port} (hostId=${hostId})`);
      let shuttingDown = false;
      const shutdown = async () => {
        if (shuttingDown) return;
        shuttingDown = true;
        await runWithDeadline(async () => {
          await started.close().catch(() => undefined);
          await Promise.resolve((service as { close?: () => Promise<void> | void }).close?.()).catch(() => undefined);
        }, 5_000);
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

  /* --------------------------- cli-updates ------------------------------ */
  const cliCmd = program.command('cli').description('Check and safely update installed AI coding CLIs (claude, codex, opencode, gemini, agy)');

  cliCmd
    .command('status')
    .description('Check installed vs latest versions of coding CLIs')
    .option('--json', 'Output JSON')
    .action(async (opts: { json?: boolean }) => {
      const snap = await checkCliUpdates({ fresh: true });
      if (opts.json) {
        console.log(JSON.stringify(snap, null, 2));
        return;
      }
      for (const t of snap.tools) {
        const ver = t.installed ? (t.currentVersion ?? 'installed') : 'not installed';
        const latest = t.latestVersion ? ` (latest ${t.latestVersion})` : '';
        const flag = t.updateAvailable ? ' [UPDATE AVAILABLE]' : '';
        console.log(`  ${t.installed ? '✓' : '✗'} ${t.id.padEnd(10)} ${ver}${latest}${flag}${t.updateCommandPreview ? ` · ${t.updateCommandPreview}` : ''}`);
      }
    });

  cliCmd
    .command('update [tool]')
    .description('Upgrade one coding CLI (claude|codex|opencode|gemini) or all outdated CLIs')
    .option('--all', 'Update all installed auto-updatable CLIs even if already current')
    .action(async (tool: string | undefined, opts: { all?: boolean }) => {
      const target = (tool ?? 'all').trim().toLowerCase();
      if (target === 'all') {
        const results = await updateAllCliTools({ onlyOutdated: !opts.all });
        if (results.length === 0) {
          console.log('All installed coding CLIs are already up to date.');
          return;
        }
        for (const r of results) {
          console.log(`${r.ok ? '✓' : '✗'} ${r.id}: ${r.message}`);
        }
        return;
      }
      if (!MANAGED_CLI_IDS.includes(target as ManagedCliId)) {
        console.error(`Unknown CLI tool: ${target}. Expected one of: ${MANAGED_CLI_IDS.join(', ')}`);
        process.exitCode = 1;
        return;
      }
      const res = await updateCliTool(target as ManagedCliId);
      console.log(`${res.ok ? '✓' : '✗'} ${res.id}: ${res.message}`);
      if (!res.ok) process.exitCode = 1;
    });

  return program;
}

const argv1 = process.argv[1] ? path.resolve(process.argv[1]) : '';
const isMain = /(?:^|[\\/])cli\.(?:m?js|ts)$/.test(argv1);
if (isMain) {
  createCli().parseAsync(process.argv).catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
