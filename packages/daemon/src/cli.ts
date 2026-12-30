#!/usr/bin/env node
/**
 * `ax-devstudio` (alias `latte`) CLI — Standalone local daemon, pairing QR generator, headless devnode, and environment doctor.
 */
import { randomBytes } from 'node:crypto';
import { promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Command, CommanderError } from 'commander';
import QRCode from 'qrcode';
import {
  AttentionStore,
  createNodeToken,
  DevHub,
  DEVNODE_PORT,
  DevProjectStore,
  initLatteWorkspace,
  LocalDevService,
  MODEL_CATALOG_TTL_MS,
  refreshLiveModelCatalog,
  startDevNodeServer,
} from '@ax-devstudio/core';
import { createLatteHttpHandler, LatteService, LocalCliLlmExecutor } from '@ax-devstudio/latte';
import { checkCliUpdates, MANAGED_CLI_IDS, updateAllCliTools, updateCliTool, type ManagedCliId } from './cli-updater.js';
import { runDoctor } from './doctor.js';
import { runLatteCheck, type CheckOptions } from './latte-check.js';
import {
  EvalCliArgError,
  runLatteEvalAblation,
  runLatteEvalBench,
  runLatteEvalDiff,
  type EvalAblationCliOptions,
  type EvalBenchCliOptions,
  type EvalDiffCliOptions,
} from './latte-eval.js';
import { createHubLatteBridge } from './latte-bridge.js';
import { DevAlertMonitor, LiveActivityMonitor, RelayPushClient } from './push-delegate.js';
import { registerMachine, RelayTunnelClient } from './relay-client.js';
import { createDaemonServer, DEFAULT_DAEMON_PORT, readDaemonPackageVersion } from './server.js';
import {
  AppDeviceStore,
  DaemonSettingsStore,
  DevOrgStore,
  expandHomePath,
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
  } catch { /* create new */ }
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
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1' || /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return `${parsed.origin}/r/${encodeURIComponent(machineId)}`;
  }
  const safeId = machineId.toLowerCase().replace(/[^a-z0-9-]/g, '-');
  return `${parsed.protocol}//${safeId}.${host}${parsed.port ? `:${parsed.port}` : ''}`;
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

export async function resolveRelayServeCredentials(input: ResolveRelayServeCredentialsInput): Promise<ResolveRelayServeCredentialsResult> {
  const explicitMachineId = input.explicitMachineId?.trim() || undefined;
  const explicitSecret = input.explicitSecret?.trim() || undefined;
  if (!input.relayUrl) return { machineId: explicitMachineId || generateDefaultMachineId(), machineSecret: explicitSecret };

  const relayUrl = normalizeRelayUrl(input.relayUrl);
  const saved = await loadRelayCredentials(input.axHome);
  const savedForRelay = saved?.relayUrl === relayUrl ? saved : undefined;

  if (explicitSecret) {
    if (explicitMachineId) return { machineId: explicitMachineId, machineSecret: explicitSecret };
    if (savedForRelay) return { machineId: savedForRelay.machineId, machineSecret: explicitSecret };
    throw new Error('Error: --machine-secret requires --machine-id (or an existing relay.json registration)');
  }
  if (savedForRelay && (!explicitMachineId || savedForRelay.machineId === explicitMachineId)) {
    return { machineId: savedForRelay.machineId, machineSecret: savedForRelay.machineSecret };
  }

  const candidateId = explicitMachineId || generateDefaultMachineId();
  try {
    const reg = await (input.registerFn ?? registerMachine)({
      relayUrl,
      machineId: candidateId,
      registrationToken: input.registrationToken?.trim() || undefined,
      label: input.hostLabel,
    });
    await saveRelayCredentials(input.axHome, { relayUrl, machineId: reg.machineId, machineSecret: reg.machineSecret, registeredAt: new Date().toISOString() });
    input.onLog?.(`[relay] registered machine ${reg.machineId} with ${relayUrl} (saved to ${path.join(input.axHome, 'relay.json')})`);
    return { machineId: reg.machineId, machineSecret: reg.machineSecret };
  } catch (err) {
    input.onError?.(`[relay] automatic registration failed: ${err instanceof Error ? err.message : String(err)}. Run 'ax-devstudio relay register --relay ${relayUrl}' to register this machine.`);
    return { machineId: candidateId, machineSecret: undefined };
  }
}

export async function resolvePairBaseUrl(input: { axHome: string; relay?: string; machineId?: string; port?: number; env?: NodeJS.ProcessEnv }): Promise<string> {
  const port = input.port || DEFAULT_DAEMON_PORT;
  const rawRelay = input.relay?.trim();
  if (!rawRelay) return `http://127.0.0.1:${port}`;
  const relayUrl = normalizeRelayUrl(rawRelay);
  const saved = await loadRelayCredentials(input.axHome);
  const effectiveId = input.machineId?.trim() || (input.env ?? process.env).AX_MACHINE_ID?.trim() || (saved?.relayUrl === relayUrl ? saved.machineId : undefined);
  return effectiveId ? buildRelayPublicUrl(relayUrl, effectiveId).replace(/\/+$/, '') : relayUrl;
}

function installShutdownHandlers(fn: () => Promise<void>, label?: string): void {
  let shuttingDown = false;
  const run = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (label) console.log(label);
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([fn(), new Promise<void>((r) => { timer = setTimeout(r, 5_000); timer.unref?.(); })]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    process.exit(0);
  };
  process.once('SIGINT', () => void run()).once('SIGTERM', () => void run());
}

export function createCli(): Command {
  const program = new Command()
    .name(path.basename(process.argv[1] ?? '') === 'latte' ? 'latte' : 'ax-devstudio')
    .description('Open-source multi-AI coding orchestration daemon & CLI')
    .version(readDaemonPackageVersion());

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
    .action(async (opts: Record<string, string | undefined>) => {
      const port = Number(opts.port) || DEFAULT_DAEMON_PORT;
      const host = opts.host ?? '127.0.0.1';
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
      const settings = new DaemonSettingsStore({ file: path.join(axHome, 'settings.json'), defaultRelayUrl });
      const initialSettings = await settings.read();

      const applyWorkspaceRoot = (wsRoot?: string) => {
        const next = [...baseExtraRoots];
        if (wsRoot) {
          const resolved = path.resolve(expandHomePath(wsRoot, userHome));
          if (!next.includes(resolved)) next.push(resolved);
        }
        extraRoots.splice(0, extraRoots.length, ...next);
      };
      applyWorkspaceRoot(initialSettings.workspaceRoot);

      const resolveCreds = (relayUrl?: string) =>
        resolveRelayServeCredentials({
          axHome, relayUrl, explicitMachineId, explicitSecret,
          registrationToken: process.env.AX_RELAY_REG_TOKEN?.trim(),
          hostLabel,
          onLog: (l) => console.log(l),
          onError: (l) => console.error(l),
        });

      let activeRelayUrl = defaultRelayUrl ?? (initialSettings.relayUrl ? normalizeRelayUrl(initialSettings.relayUrl) : undefined);
      let { machineId, machineSecret } = await resolveCreds(activeRelayUrl);

      const projectStore = new DevProjectStore(path.join(axHome, 'dev-studio', 'projects.json'), { seedIfMissing: false });
      const attentionStore = new AttentionStore(path.join(axHome, 'dev-studio', 'attention-state.json'));
      const localToken = await loadOrCreateSecret(path.join(axHome, 'local.token'));
      const archivedSessions = async () => new Set((await devOrg.read()).archived);

      const localService = new LocalDevService({
        axHome, userHome, hostId, extraRoots, projectStore, archivedSessions,
        onRateLimit: (r) => telemetry.recordRateLimit(r),
        onTurnUsage: (ev) => telemetry.recordLlmCall(ev),
        resolveImageConfig: async () => {
          const s = await settings.read();
          return { ...(s.geminiApiKey ? { apiKey: s.geminiApiKey } : {}), ...(s.imageModel ? { model: s.imageModel } : {}) };
        },
      });
      const hub = new DevHub({
        local: localService, localLabel: hostLabel, attentionStore, projectStore, archivedSessions,
        onRateLimit: (r) => telemetry.recordRateLimit(r),
        audit: async (kind, ref, detail) => { telemetry.recordAudit('hub', kind, ref, detail); },
      });

      let tunnel: RelayTunnelClient | undefined;
      const computePublicUrl = (rUrl?: string, mId?: string) =>
        opts.publicUrl?.trim() || (rUrl && mId ? buildRelayPublicUrl(rUrl, mId) : `http://${host}:${port}`);
      let activePublicUrl = computePublicUrl(activeRelayUrl, machineId);

      const latteService = new LatteService({
        dataDir: axHome,
        bridge: createHubLatteBridge({ hub, telemetry, projectStore, localHostId: hostId, userHome, extraRoots }),
        llm: new LocalCliLlmExecutor({ resolveCwd: async () => (await projectStore.read())[0]?.primaryRepo }),
      });
      latteService.start();

      const getNotificationPrefs = () => {
        const s = settings.current();
        return { notifyChat: s.notifyChat, notifyApprovals: s.notifyApprovals, notifySessionDone: s.notifySessionDone };
      };
      const push = new RelayPushClient({ relayUrl: activeRelayUrl, machineId, machineSecret, devices, getNotificationPrefs, onLog: (l) => console.log(l) });
      const activity = new LiveActivityMonitor({ hub, devices, push, file: path.join(axHome, 'activities.json') });

      const daemonServer = createDaemonServer({
        host, port, hub, devices, devOrg, telemetry, settings, localToken, publicUrl: activePublicUrl,
        userHome, extraRoots, push, activity, latteRouter: createLatteHttpHandler(latteService),
        getLastSeq: () => latteService.store.getLatestSeq(),
        getRelayStatus: () => ({
          ...(activeRelayUrl ? { relayUrl: activeRelayUrl } : {}),
          publicUrl: activePublicUrl,
          connected: Boolean(tunnel?.isConnected),
          ...(activeRelayUrl && machineId ? { machineId } : {}),
        }),
        onLog: (l) => console.log(l),
      });

      const addr = await daemonServer.listen(port, host);
      console.log(`[ax-devstudio] listening on http://${addr.address}:${addr.port} (hostId=${hostId}, home=${axHome})`);

      void refreshLiveModelCatalog({ userHome }).catch(() => undefined);
      const modelCatalogTimer = setInterval(() => { void refreshLiveModelCatalog({ userHome, force: true }).catch(() => undefined); }, MODEL_CATALOG_TTL_MS);
      modelCatalogTimer.unref?.();

      const alerts = new DevAlertMonitor({ hub, devices, push, hasActiveStream: (id) => daemonServer.hasActiveStream(id), getNotificationPrefs });
      alerts.start();

      const localTargetHost = addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address;
      const startTunnelIfReady = () => {
        if (activeRelayUrl && machineSecret) {
          tunnel = new RelayTunnelClient({ relayUrl: activeRelayUrl, machineId, machineSecret, localPort: addr.port, localHost: localTargetHost, onLog: (l) => console.log(l) });
          push.setTunnel(tunnel);
          tunnel.start();
        }
      };
      startTunnelIfReady();

      let relayReconcileChain: Promise<void> = Promise.resolve();
      const offSettings = settings.onChange((next) => {
        applyWorkspaceRoot(next.workspaceRoot);
        const nextRelay = next.relayUrl ? normalizeRelayUrl(next.relayUrl) : undefined;
        if (nextRelay === activeRelayUrl) return;
        relayReconcileChain = relayReconcileChain.catch(() => undefined).then(async () => {
          if (tunnel) { const prev = tunnel; tunnel = undefined; push.setTunnel(undefined); await prev.stop().catch(() => undefined); }
          activeRelayUrl = nextRelay;
          ({ machineId, machineSecret } = await resolveCreds(activeRelayUrl));
          activePublicUrl = computePublicUrl(activeRelayUrl, machineId);
          push.setRelayConfig({ relayUrl: activeRelayUrl, machineId, machineSecret });
          startTunnelIfReady();
        });
      });

      installShutdownHandlers(async () => {
        clearInterval(modelCatalogTimer);
        offSettings();
        alerts.stop();
        activity.stop();
        try { await Promise.resolve(latteService.stop()); } catch { /* ignore */ }
        await tunnel?.stop().catch(() => undefined);
        await daemonServer.close().catch(() => undefined);
        await Promise.resolve((hub as { close?: () => Promise<void> | void }).close?.()).catch(() => undefined);
        await Promise.resolve((localService as { close?: () => Promise<void> | void }).close?.()).catch(() => undefined);
        telemetry.close();
      }, '\n[ax-devstudio] shutting down...');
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
    .action(async (opts: { relay?: string; machineId?: string; port: string; name: string; platform: string; home?: string; json?: boolean }) => {
      const axHome = resolveStudioHome(opts.home);
      const devices = new AppDeviceStore({ file: path.join(axHome, 'devices.json') });
      const platform: DevicePlatform = opts.platform === 'macos' || opts.platform === 'android' ? opts.platform : 'ios';
      const baseUrl = await resolvePairBaseUrl({ axHome, relay: opts.relay, machineId: opts.machineId, port: Number(opts.port) || DEFAULT_DAEMON_PORT });
      const pairing = await devices.createPairing({ name: opts.name, platform, baseUrl });
      const pairUrl = buildPairUrl(baseUrl, pairing.nonce, pairing.code);
      if (opts.json) return console.log(JSON.stringify({ ok: true, pairUrl, baseUrl, ...pairing }, null, 2));
      console.log(await QRCode.toString(pairUrl, { type: 'terminal', small: true }));
      console.log(`Pairing URL : ${pairUrl}\n6-Digit Code: ${pairing.code}\nExpires At  : ${pairing.expiresAt}`);
    });

  /* ------------------------------ relay --------------------------------- */
  program
    .command('relay')
    .description('Manage Cloud Relay machine registration & credentials')
    .command('register')
    .description('Register this machine with a Cloud Relay server and save credentials to ~/.ax-devstudio/relay.json')
    .requiredOption('--relay <url>', 'Cloud Relay URL (e.g. https://relay.example.com)')
    .option('--machine-id <id>', 'Preferred machine ID (defaults to <hostname>-<random4>)')
    .option('--token <regToken>', 'Relay registration token (defaults to AX_RELAY_REG_TOKEN)')
    .option('--label <label>', 'Human-friendly machine label')
    .option('--home <dir>', 'Data directory (defaults to AX_STUDIO_HOME or ~/.ax-devstudio)')
    .option('--json', 'Output registration details as JSON')
    .action(async (opts: { relay: string; machineId?: string; token?: string; label?: string; home?: string; json?: boolean }) => {
      const axHome = resolveStudioHome(opts.home);
      const relayUrl = normalizeRelayUrl(opts.relay);
      const reg = await registerMachine({
        relayUrl,
        machineId: opts.machineId?.trim() || generateDefaultMachineId(),
        registrationToken: opts.token?.trim() || process.env.AX_RELAY_REG_TOKEN?.trim(),
        label: opts.label?.trim() || resolveDefaultHostLabel(),
      });
      const savedFile = await saveRelayCredentials(axHome, { relayUrl, machineId: reg.machineId, machineSecret: reg.machineSecret, registeredAt: new Date().toISOString() });
      const publicUrl = reg.relayUrl ?? buildRelayPublicUrl(relayUrl, reg.machineId);
      if (opts.json) return console.log(JSON.stringify({ ok: true, relayUrl, machineId: reg.machineId, publicUrl, credentialsFile: savedFile }, null, 2));
      console.log(`Registered machine "${reg.machineId}" with ${relayUrl}\nPublic URL  : ${publicUrl}\nCredentials : ${savedFile} (mode 0600)\nNext step   : ax-devstudio serve --relay ${relayUrl}`);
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
      const service = new LocalDevService({ axHome, userHome, hostId, extraRoots: parseWorkspaceRoots(process.env.AX_WORKSPACE_ROOTS, userHome) });
      const started = await startDevNodeServer({ backend: service, axHome, port: Number(opts.port) || DEVNODE_PORT });
      console.log(`[ax-devstudio devnode] listening on port ${started.port} (hostId=${hostId})`);
      installShutdownHandlers(async () => {
        await started.close().catch(() => undefined);
        await Promise.resolve((service as { close?: () => Promise<void> | void }).close?.()).catch(() => undefined);
      });
    });

  devnode
    .command('pair')
    .description('Create or rotate the Bearer token for a headless remote Dev Studio node')
    .option('--home <dir>', 'Data directory (defaults to AX_STUDIO_HOME or ~/.ax-devstudio)')
    .action(async (opts: { home?: string }) => {
      console.log(`DevNode Bearer Token (shown once):\n${await createNodeToken(resolveStudioHome(opts.home))}`);
    });

  /* ------------------------------ init ---------------------------------- */
  program
    .command('init [dir]')
    .description('Scaffold .latte/ (design principles, project goals, research rules, gates.json) in a repository')
    .option('--force', 'Overwrite existing .latte/ files')
    .option('--name <projectName>', 'Project name used in project-goals.md (defaults to the directory name)')
    .option('--json', 'Output the result as JSON')
    .action(async (dir: string | undefined, opts: { force?: boolean; name?: string; json?: boolean }) => {
      const res = await initLatteWorkspace(dir ?? process.cwd(), { force: opts.force, projectName: opts.name });
      if (opts.json) return console.log(JSON.stringify({ ok: true, ...res }, null, 2));
      console.log([
        `Latte workspace: ${res.root}`,
        ...res.created.map((f) => `  ✓ wrote ${f}`),
        ...res.skipped.map((f) => `  - kept  ${f} (already exists)`),
        res.created.length ? 'Next step: edit .latte/project-goals.md and commit .latte/.' : 'Nothing to do. Use --force to overwrite.',
      ].join('\n'));
    });

  /* ------------------------------ check --------------------------------- */
  program
    .command('check [dir]')
    .description('Check .latte/ principles, gate configuration and source invariants (defaults to cwd)')
    .option('--changed [baseRef]', 'Check tracked changes against a Git ref (default HEAD), including added lines for secrets')
    .option('--strict', 'Fail on warnings as well as errors')
    .option('--json', 'Output the report as JSON')
    .action(async (dir: string | undefined, opts: CheckOptions) => {
      try {
        if (!await runLatteCheck(dir ?? process.cwd(), opts)) process.exitCode = 1;
      } catch (err) {
        const error = err instanceof Error ? err.message : String(err);
        if (opts.json) console.log(JSON.stringify({ passed: false, error }));
        else console.error(error);
        process.exitCode = 1;
      }
    });

  /* ------------------------------ eval ---------------------------------- */
  const evalCmd = program
    .command('eval')
    .description('Run empirical skill ablation suites, benchmark suites, and CI report diffs')
    .allowExcessArguments(true)
    .exitOverride()
    .action((_opts: unknown, cmd: Command) => {
      if (cmd.args.length > 0) {
        console.error(`error: unknown command '${cmd.args[0]}'`);
      } else {
        console.error('Error [CLI_ARG_ERROR]: Missing eval subcommand. Expected one of: ablation, bench, diff');
      }
      process.exitCode = 2;
    });

  evalCmd
    .command('ablation')
    .description('Run an async skill ablation experiment (loo | additive | blind-fanout)')
    .allowExcessArguments(false)
    .option('--mode <mode>', 'Ablation mode (loo | additive | blind-fanout)', 'loo')
    .option('--driver <driver>', 'Execution driver (mock | cli)', 'mock')
    .option('--cli-cmd <command>', 'External CLI executable when --driver cli')
    .option('--cli-arg <arg>', 'Repeatable argument forwarded to --cli-cmd', (val: string, acc: string[]) => [...acc, val], [] as string[])
    .option('--trials <n>', 'Number of trials per case per arm (1..10)', '3')
    .option('--seed <int>', 'Deterministic PRNG seed for order shuffle', '42')
    .option('--concurrency <n>', 'Max concurrent trial sandboxes', '4')
    .option('--max-budget-usd <usd>', 'Hard USD budget limit across the suite', '5')
    .option('--categories <csv>', 'Comma-separated benchmark categories')
    .option('--cases <csv>', 'Comma-separated benchmark case IDs')
    .option('--rules <csv>', 'Comma-separated skill rule IDs')
    .option('--repo <dir>', 'Optional git repository root for worktree sandboxes')
    .option('--worktree', 'Use detached git worktree sandboxes when --repo is a git repo')
    .option('--alpha <p>', 'McNemar exact test alpha significance level', '0.05')
    .option('--max-token-overhead <n>', 'Token overhead cap for keep recommendation', '50000')
    .option('--out <file>', 'Write secret-masked JSON report artifact (mode 0600)')
    .option('--json', 'Output secret-masked JSON report to stdout')
    .option('--fail-on-regression', 'Exit 1 if any rule ablation detects regressions')
    .exitOverride()
    .action(async (opts: Record<string, unknown>) => {
      const outcome = await runLatteEvalAblation({
        mode: opts.mode as string | undefined,
        driver: opts.driver as string | undefined,
        cliCmd: opts.cliCmd as string | undefined,
        cliArgs: opts.cliArg as string[] | undefined,
        trials: opts.trials as string | undefined,
        seed: opts.seed as string | undefined,
        concurrency: opts.concurrency as string | undefined,
        maxBudgetUsd: opts.maxBudgetUsd as string | undefined,
        categories: opts.categories as string | undefined,
        cases: opts.cases as string | undefined,
        rules: opts.rules as string | undefined,
        repo: opts.repo as string | undefined,
        worktree: Boolean(opts.worktree),
        alpha: opts.alpha as string | undefined,
        maxTokenOverhead: opts.maxTokenOverhead as string | undefined,
        out: opts.out as string | undefined,
        json: Boolean(opts.json),
        failOnRegression: Boolean(opts.failOnRegression),
      } satisfies EvalAblationCliOptions);
      process.exitCode = outcome.exitCode;
    });

  evalCmd
    .command('bench')
    .description('Run the 12-case empirical skill benchmark suite')
    .allowExcessArguments(false)
    .option('--driver <driver>', 'Execution driver (mock | cli)', 'mock')
    .option('--cli-cmd <command>', 'External CLI executable when --driver cli')
    .option('--cli-arg <arg>', 'Repeatable argument forwarded to --cli-cmd', (val: string, acc: string[]) => [...acc, val], [] as string[])
    .option('--trials <n>', 'Number of trials per case (1..10)', '1')
    .option('--seed <int>', 'Deterministic PRNG seed for order shuffle', '42')
    .option('--concurrency <n>', 'Max concurrent trial sandboxes', '4')
    .option('--max-budget-usd <usd>', 'Hard USD budget limit', '5')
    .option('--categories <csv>', 'Comma-separated benchmark categories')
    .option('--cases <csv>', 'Comma-separated benchmark case IDs')
    .option('--rules <csv>', 'Comma-separated active rule IDs (defaults to all)')
    .option('--no-rules', 'Run baseline benchmark with zero rules active')
    .option('--repo <dir>', 'Optional git repository root for worktree sandboxes')
    .option('--worktree', 'Use detached git worktree sandboxes when --repo is a git repo')
    .option('--min-pass-rate <rate>', 'Fail with exit code 1 if overall pass@1 < rate (0..1)')
    .option('--out <file>', 'Write secret-masked JSON report artifact (mode 0600)')
    .option('--json', 'Output secret-masked JSON report to stdout')
    .exitOverride()
    .action(async (opts: Record<string, unknown>) => {
      const outcome = await runLatteEvalBench({
        driver: opts.driver as string | undefined,
        cliCmd: opts.cliCmd as string | undefined,
        cliArgs: opts.cliArg as string[] | undefined,
        trials: opts.trials as string | undefined,
        seed: opts.seed as string | undefined,
        concurrency: opts.concurrency as string | undefined,
        maxBudgetUsd: opts.maxBudgetUsd as string | undefined,
        categories: opts.categories as string | undefined,
        cases: opts.cases as string | undefined,
        rules: typeof opts.rules === 'string' ? opts.rules : undefined,
        noRules: opts.rules === false,
        repo: opts.repo as string | undefined,
        worktree: Boolean(opts.worktree),
        minPassRate: opts.minPassRate as string | undefined,
        out: opts.out as string | undefined,
        json: Boolean(opts.json),
      } satisfies EvalBenchCliOptions);
      process.exitCode = outcome.exitCode;
    });

  evalCmd
    .command('diff <baseline> <candidate>')
    .description('Diff two eval JSON reports for CI regression detection')
    .allowExcessArguments(false)
    .option('--tolerance <delta>', 'Allowed pass-rate drop tolerance before flagging regression (0..1)', '0')
    .option('--fail-on-regression', 'Exit 1 when regressions are detected')
    .option('--out <file>', 'Write secret-masked JSON diff artifact (mode 0600)')
    .option('--json', 'Output secret-masked JSON diff to stdout')
    .exitOverride()
    .action(async (baseline: string, candidate: string, opts: Record<string, unknown>) => {
      const outcome = await runLatteEvalDiff(baseline, candidate, {
        tolerance: opts.tolerance as string | undefined,
        failOnRegression: Boolean(opts.failOnRegression),
        out: opts.out as string | undefined,
        json: Boolean(opts.json),
      } satisfies EvalDiffCliOptions);
      process.exitCode = outcome.exitCode;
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
      if (opts.json) return console.log(JSON.stringify(report, null, 2));
      console.log(`AX Dev Studio Doctor (${report.hostname} · ${report.platform}/${report.arch} · Node ${report.nodeVersion})\nHome: ${report.studioHome}\n\nDetected CLIs:`);
      for (const t of report.tools) {
        const login = t.loggedIn !== undefined ? (t.loggedIn ? ' [logged in]' : ' [not logged in]') : '';
        console.log(`  ${t.installed ? '✓' : '✗'} ${t.name.padEnd(10)} ${t.installed ? (t.version ?? t.bin) : 'not found'}${login}`);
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
      if (opts.json) return console.log(JSON.stringify(snap, null, 2));
      for (const t of snap.tools) {
        const ver = t.installed ? (t.currentVersion ?? 'installed') : 'not installed';
        const latest = t.latestVersion ? ` (latest ${t.latestVersion})` : '';
        console.log(`  ${t.installed ? '✓' : '✗'} ${t.id.padEnd(10)} ${ver}${latest}${t.updateAvailable ? ' [UPDATE AVAILABLE]' : ''}${t.updateCommandPreview ? ` · ${t.updateCommandPreview}` : ''}`);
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
        if (!results.length) return console.log('All installed coding CLIs are already up to date.');
        for (const r of results) console.log(`${r.ok ? '✓' : '✗'} ${r.id}: ${r.message}`);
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

/** Resolves the script path: a package manager may start this file through a `latte` or `ax-devstudio` symlink. */
function invokedScript(): string {
  if (!process.argv[1]) return '';
  try {
    return realpathSync(process.argv[1]);
  } catch {
    return path.resolve(process.argv[1]);
  }
}

const COMMANDER_ARG_ERROR_CODES = new Set([
  'commander.missingArgument',
  'commander.missingMandatoryOptionValue',
  'commander.optionMissingArgument',
  'commander.unknownOption',
  'commander.unknownCommand',
  'commander.excessArguments',
  'commander.invalidArgument',
]);

if (/(?:^|[\\/])cli\.(?:m?js|ts)$/.test(invokedScript())) {
  createCli().parseAsync(process.argv).catch((err) => {
    if (err instanceof CommanderError) {
      if (err.exitCode === 0) process.exit(0);
      if (COMMANDER_ARG_ERROR_CODES.has(err.code)) process.exit(2);
      process.exit(err.exitCode || 1);
    }
    if (err instanceof EvalCliArgError) {
      console.error(err.message);
      process.exit(2);
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
