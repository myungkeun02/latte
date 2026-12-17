import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { createApnsService, type ApnsService, type ApnsServiceConfig } from './apns.js';
import { loadConfigFromEnv, type RelayPushConfig } from './config.js';
import { RelayMachineRegistry } from './registry.js';
import { routeHttpRequest, routeUpgradeRequest, type RouterDeps } from './router.js';
import { createDefaultLogger, RelaySecurityGuards, type RelayLogger } from './security.js';
import { TunnelManager } from './tunnel.js';

export interface CreateRelayPushServerOptions {
  config?: Partial<RelayPushConfig> & {
    apns?: Partial<RelayPushConfig['apns']>;
    limits?: Partial<RelayPushConfig['limits']>;
  };
  registry?: RelayMachineRegistry;
  apns?: ApnsService;
  apnsOptions?: Partial<ApnsServiceConfig>;
  security?: RelaySecurityGuards;
  log?: RelayLogger;
  now?: () => number;
}

export interface RelayPushServer {
  readonly server: http.Server;
  readonly config: RelayPushConfig;
  readonly registry: RelayMachineRegistry;
  readonly tunnelManager: TunnelManager;
  readonly apns: ApnsService;
  readonly security: RelaySecurityGuards;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  address(): AddressInfo | null;
  close(): Promise<void>;
}

function mergeConfig(overrides?: CreateRelayPushServerOptions['config']): RelayPushConfig {
  const base = loadConfigFromEnv({});
  if (!overrides) return base;
  return {
    ...base,
    ...overrides,
    apns: {
      ...base.apns,
      ...(overrides.apns ?? {}),
    },
    limits: {
      ...base.limits,
      ...(overrides.limits ?? {}),
    },
  };
}

export function createRelayPushServer(options: CreateRelayPushServerOptions = {}): RelayPushServer {
  const config = mergeConfig(options.config);
  const log = options.log ?? createDefaultLogger(config.enableLogs);
  const startedAt = Date.now();

  const registry =
    options.registry ??
    new RelayMachineRegistry({
      statePath: config.statePath,
      seedMachines: config.seedMachines,
    });

  const apns =
    options.apns ??
    createApnsService({
      bundleId: config.apns.bundleId,
      teamId: config.apns.teamId,
      keyId: config.apns.keyId,
      keyPath: config.apns.keyPath,
      keyPem: config.apns.keyPem,
      dryRun: config.apns.dryRun,
      ...options.apnsOptions,
    });

  const security =
    options.security ??
    new RelaySecurityGuards({
      now: options.now,
      ipMaxRequestsPerMinute: config.limits.ipMaxRequestsPerMinute,
      machineMaxRequestsPerMinute: config.limits.machineMaxRequestsPerMinute,
      pairing: {
        maxRequestsPerWindow: config.limits.pairingMaxRequestsPerWindow,
        windowMs: config.limits.pairingWindowMs,
        lockoutThreshold: config.limits.pairingLockoutThreshold,
        lockoutDurationMs: config.limits.pairingLockoutDurationMs,
      },
    });

  const tunnelManager = new TunnelManager({
    registry,
    apns,
    log,
    heartbeatIntervalMs: config.limits.heartbeatIntervalMs,
    heartbeatTimeoutMs: config.limits.heartbeatTimeoutMs,
    maxUploadBytes: config.limits.maxUploadBytes,
    maxResponseBytes: config.limits.maxResponseBytes,
    chunkSizeBytes: config.limits.chunkSizeBytes,
  });

  const routerDeps: RouterDeps = {
    config,
    registry,
    tunnelManager,
    apns,
    security,
    log,
    startedAt,
  };

  const server = http.createServer((req, res) => {
    void routeHttpRequest(req, res, routerDeps).catch(() => {
      if (!res.headersSent && !res.writableEnded) {
        const body = JSON.stringify({ ok: false, error: 'internal_error' });
        res.writeHead(500, {
          'content-type': 'application/json; charset=utf-8',
          'content-length': String(Buffer.byteLength(body)),
        });
        res.end(body);
      }
    });
  });

  server.on('upgrade', (req, socket, head) => {
    routeUpgradeRequest(req, socket, head, routerDeps);
  });

  // Periodic cleanup of rate-limit buckets and expired pairing lockouts
  const pruneTimer = setInterval(() => {
    security.prune();
  }, 5 * 60_000);
  pruneTimer.unref?.();

  return {
    server,
    config,
    registry,
    tunnelManager,
    apns,
    security,

    listen(port = config.port, host = config.host): Promise<AddressInfo> {
      return new Promise((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          const addr = server.address();
          if (!addr || typeof addr === 'string') {
            reject(new Error('Expected TCP address from HTTP server'));
            return;
          }
          log({
            level: 'info',
            event: 'server_listening',
            reason: `${addr.address}:${addr.port} (domain=${config.relayBaseDomain}, apns=${apns.mode})`,
          });
          resolve(addr);
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, host);
      });
    },

    address(): AddressInfo | null {
      const addr = server.address();
      return addr && typeof addr !== 'string' ? addr : null;
    },

    async close(): Promise<void> {
      clearInterval(pruneTimer);
      tunnelManager.closeAll();
      apns.close();
      await new Promise<void>((resolve) => {
        if (!server.listening) {
          resolve();
          return;
        }
        server.close(() => resolve());
      });
    },
  };
}
