import { DEFAULT_APNS_MAX_QUEUE_PER_DEVICE, DEFAULT_APNS_MAX_TOTAL_QUEUED } from './apns.js';
import {
  CHUNK_SIZE_BYTES,
  DEFAULT_MAX_HTTP_STREAMS_PER_MACHINE,
  DEFAULT_MAX_WS_STREAMS_PER_MACHINE,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  MAX_UPLOAD_BYTES,
} from './protocol.js';
import type { SeedMachineConfig } from './registry.js';

export const DEFAULT_MAX_MACHINES = 5_000;

export interface RelayPushConfig {
  host: string;
  port: number;
  relayBaseDomain: string;
  publicScheme: 'http' | 'https';
  trustProxy: boolean;
  trustedProxies: string[];
  forceHttpsProto: boolean;
  allowOpenRegistration: boolean;
  registrationToken?: string;
  metricsToken?: string;
  statePath?: string;
  seedMachines?: SeedMachineConfig[];
  apns: { bundleId: string; teamId?: string; keyId?: string; keyPath?: string; keyPem?: string; dryRun?: boolean };
  limits: {
    heartbeatIntervalMs: number;
    heartbeatTimeoutMs: number;
    maxUploadBytes: number;
    maxResponseBytes: number;
    chunkSizeBytes: number;
    maxMachines: number;
    maxHttpStreamsPerMachine: number;
    maxWsStreamsPerMachine: number;
    maxConcurrentPushesPerMachine: number;
    apnsMaxQueuePerDevice: number;
    apnsMaxTotalQueued: number;
    httpStreamIdleTimeoutMs: number;
    clientWsPingIntervalMs: number;
    clientWsPongTimeoutMs: number;
    tunnelHighWaterMarkBytes: number;
    clientWsMaxBufferedBytes: number;
    ipMaxRequestsPerMinute: number;
    machineMaxRequestsPerMinute: number;
    registrationMaxRequestsPerHour: number;
    registrationWindowMs: number;
    wsUpgradeMaxRequestsPerMinute: number;
    pairingMaxRequestsPerWindow: number;
    pairingWindowMs: number;
    pairingLockoutThreshold: number;
    pairingLockoutDurationMs: number;
  };
  enableLogs: boolean;
}

const parseBool = (value: string | undefined, fallback: boolean): boolean => {
  const n = value?.trim().toLowerCase();
  return n === '1' || n === 'true' || n === 'yes' ? true : n === '0' || n === 'false' || n === 'no' ? false : fallback;
};

const parsePosInt = (value: string | undefined, fallback: number): number => {
  const n = value ? Number.parseInt(value, 10) : Number.NaN;
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const LIMIT_ENV_MAP: Record<keyof RelayPushConfig['limits'], [string, number]> = {
  heartbeatIntervalMs: ['RELAY_HEARTBEAT_INTERVAL_MS', HEARTBEAT_INTERVAL_MS],
  heartbeatTimeoutMs: ['RELAY_HEARTBEAT_TIMEOUT_MS', HEARTBEAT_TIMEOUT_MS],
  maxUploadBytes: ['RELAY_MAX_UPLOAD_BYTES', MAX_UPLOAD_BYTES],
  maxResponseBytes: ['RELAY_MAX_RESPONSE_BYTES', MAX_RESPONSE_BYTES],
  chunkSizeBytes: ['RELAY_CHUNK_SIZE_BYTES', CHUNK_SIZE_BYTES],
  maxMachines: ['RELAY_MAX_MACHINES', DEFAULT_MAX_MACHINES],
  maxHttpStreamsPerMachine: ['RELAY_MAX_HTTP_STREAMS_PER_MACHINE', DEFAULT_MAX_HTTP_STREAMS_PER_MACHINE],
  maxWsStreamsPerMachine: ['RELAY_MAX_WS_STREAMS_PER_MACHINE', DEFAULT_MAX_WS_STREAMS_PER_MACHINE],
  maxConcurrentPushesPerMachine: ['RELAY_MAX_CONCURRENT_PUSHES_PER_MACHINE', 16],
  apnsMaxQueuePerDevice: ['RELAY_APNS_MAX_QUEUE_PER_DEVICE', DEFAULT_APNS_MAX_QUEUE_PER_DEVICE],
  apnsMaxTotalQueued: ['RELAY_APNS_MAX_TOTAL_QUEUED', DEFAULT_APNS_MAX_TOTAL_QUEUED],
  httpStreamIdleTimeoutMs: ['RELAY_HTTP_STREAM_IDLE_TIMEOUT_MS', 60_000],
  clientWsPingIntervalMs: ['RELAY_CLIENT_WS_PING_INTERVAL_MS', 30_000],
  clientWsPongTimeoutMs: ['RELAY_CLIENT_WS_PONG_TIMEOUT_MS', 10_000],
  tunnelHighWaterMarkBytes: ['RELAY_TUNNEL_HIGH_WATER_MARK_BYTES', 2 * 1024 * 1024],
  clientWsMaxBufferedBytes: ['RELAY_CLIENT_WS_MAX_BUFFERED_BYTES', 4 * 1024 * 1024],
  ipMaxRequestsPerMinute: ['RELAY_IP_RPM', 600],
  machineMaxRequestsPerMinute: ['RELAY_MACHINE_RPM', 1_200],
  registrationMaxRequestsPerHour: ['RELAY_REGISTRATION_MAX_PER_HOUR', 10],
  registrationWindowMs: ['RELAY_REGISTRATION_WINDOW_MS', 60 * 60_000],
  wsUpgradeMaxRequestsPerMinute: ['RELAY_WS_UPGRADE_RPM', 60],
  pairingMaxRequestsPerWindow: ['RELAY_PAIRING_MAX_REQ', 20],
  pairingWindowMs: ['RELAY_PAIRING_WINDOW_MS', 10 * 60_000],
  pairingLockoutThreshold: ['RELAY_PAIRING_LOCKOUT_THRESHOLD', 10],
  pairingLockoutDurationMs: ['RELAY_PAIRING_LOCKOUT_MS', 15 * 60_000],
};

function parseSeedMachines(raw: string | undefined): SeedMachineConfig[] | undefined {
  if (!raw?.trim()) return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) throw new Error('RELAY_MACHINES_JSON must be a JSON array');
  return parsed as SeedMachineConfig[];
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RelayPushConfig {
  const isProd = (env.NODE_ENV ?? '').trim().toLowerCase() === 'production';
  const limits = Object.fromEntries(
    Object.entries(LIMIT_ENV_MAP).map(([k, [envKey, def]]) => [k, parsePosInt(env[envKey], def)]),
  ) as RelayPushConfig['limits'];

  return {
    host: (env.RELAY_HOST ?? '0.0.0.0').trim(),
    port: parsePosInt(env.RELAY_PORT ?? env.PORT, 8787),
    relayBaseDomain: (env.RELAY_BASE_DOMAIN ?? 'relay.localhost').trim().toLowerCase(),
    publicScheme: env.RELAY_PUBLIC_SCHEME === 'http' ? 'http' : 'https',
    trustProxy: parseBool(env.RELAY_TRUST_PROXY, false),
    trustedProxies: (env.RELAY_TRUSTED_PROXIES ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    forceHttpsProto: parseBool(env.RELAY_FORCE_HTTPS_PROTO, false),
    allowOpenRegistration: parseBool(env.RELAY_ALLOW_OPEN_REGISTRATION, !isProd),
    ...(env.RELAY_REGISTRATION_TOKEN ? { registrationToken: env.RELAY_REGISTRATION_TOKEN } : {}),
    ...(env.RELAY_METRICS_TOKEN ? { metricsToken: env.RELAY_METRICS_TOKEN } : {}),
    ...(env.RELAY_STATE_PATH ? { statePath: env.RELAY_STATE_PATH } : {}),
    ...(env.RELAY_MACHINES_JSON ? { seedMachines: parseSeedMachines(env.RELAY_MACHINES_JSON) } : {}),
    apns: {
      bundleId: (env.APNS_BUNDLE_ID ?? 'dev.axstudio.app').trim(),
      ...(env.APNS_TEAM_ID ? { teamId: env.APNS_TEAM_ID.trim() } : {}),
      ...(env.APNS_KEY_ID ? { keyId: env.APNS_KEY_ID.trim() } : {}),
      ...(env.APNS_KEY_PATH ? { keyPath: env.APNS_KEY_PATH.trim() } : {}),
      ...(env.APNS_KEY_PEM ? { keyPem: env.APNS_KEY_PEM } : {}),
      dryRun: parseBool(env.APNS_DRY_RUN, false),
    },
    limits,
    enableLogs: parseBool(env.RELAY_LOGS, true),
  };
}
