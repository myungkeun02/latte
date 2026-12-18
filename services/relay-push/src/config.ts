import {
  CHUNK_SIZE_BYTES,
  HEARTBEAT_INTERVAL_MS,
  HEARTBEAT_TIMEOUT_MS,
  MAX_RESPONSE_BYTES,
  MAX_UPLOAD_BYTES,
} from './protocol.js';
import type { SeedMachineConfig } from './registry.js';

export interface RelayPushConfig {
  host: string;
  port: number;
  /** Base domain for per-machine subdomain routing (e.g. "relay.axstudio.dev"). */
  relayBaseDomain: string;
  /** Public scheme used when building URLs in registration responses ("https" or "http"). */
  publicScheme: 'http' | 'https';
  /** Trust X-Forwarded-For / CF-Connecting-IP / X-Forwarded-Proto / X-Forwarded-Host from reverse proxy (default: false). */
  trustProxy: boolean;
  /** Comma-separated trusted reverse proxy IPs or IPv4/IPv6 CIDRs (e.g. "127.0.0.1,::1,10.0.0.0/8"). */
  trustedProxies: string[];
  /** Always inject X-Forwarded-Proto: https when forwarding to Mac daemons. */
  forceHttpsProto: boolean;
  /** Allow POST /v1/machines/register (set registrationToken to require an admin/onboarding token). */
  allowOpenRegistration: boolean;
  registrationToken?: string;
  /** Optional JSON file path to persist registered machine hashes across restarts. */
  statePath?: string;
  /** Pre-seeded machines (from RELAY_MACHINES_JSON env var or programmatic options). */
  seedMachines?: SeedMachineConfig[];
  /** APNs settings */
  apns: {
    bundleId: string;
    teamId?: string;
    keyId?: string;
    keyPath?: string;
    keyPem?: string;
    dryRun?: boolean;
  };
  /** Tunnel and edge protection limits */
  limits: {
    heartbeatIntervalMs: number;
    heartbeatTimeoutMs: number;
    maxUploadBytes: number;
    maxResponseBytes: number;
    chunkSizeBytes: number;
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

function parseBool(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === '1' || normalized === 'true' || normalized === 'yes') return true;
  if (normalized === '0' || normalized === 'false' || normalized === 'no') return false;
  return fallback;
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function parseCsvList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseSeedMachines(raw: string | undefined): SeedMachineConfig[] | undefined {
  if (!raw || !raw.trim()) return undefined;
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error('RELAY_MACHINES_JSON must be a JSON array');
  }
  return parsed as SeedMachineConfig[];
}

export function loadConfigFromEnv(env: NodeJS.ProcessEnv = process.env): RelayPushConfig {
  const publicScheme = env.RELAY_PUBLIC_SCHEME === 'http' ? 'http' : 'https';
  const relayBaseDomain = (env.RELAY_BASE_DOMAIN ?? 'relay.localhost').trim().toLowerCase();

  return {
    host: (env.RELAY_HOST ?? '0.0.0.0').trim(),
    port: parsePositiveInt(env.RELAY_PORT ?? env.PORT, 8787),
    relayBaseDomain,
    publicScheme,
    trustProxy: parseBool(env.RELAY_TRUST_PROXY, false),
    trustedProxies: parseCsvList(env.RELAY_TRUSTED_PROXIES),
    forceHttpsProto: parseBool(env.RELAY_FORCE_HTTPS_PROTO, false),
    allowOpenRegistration: parseBool(env.RELAY_ALLOW_OPEN_REGISTRATION, true),
    ...(env.RELAY_REGISTRATION_TOKEN ? { registrationToken: env.RELAY_REGISTRATION_TOKEN } : {}),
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
    limits: {
      heartbeatIntervalMs: parsePositiveInt(env.RELAY_HEARTBEAT_INTERVAL_MS, HEARTBEAT_INTERVAL_MS),
      heartbeatTimeoutMs: parsePositiveInt(env.RELAY_HEARTBEAT_TIMEOUT_MS, HEARTBEAT_TIMEOUT_MS),
      maxUploadBytes: parsePositiveInt(env.RELAY_MAX_UPLOAD_BYTES, MAX_UPLOAD_BYTES),
      maxResponseBytes: parsePositiveInt(env.RELAY_MAX_RESPONSE_BYTES, MAX_RESPONSE_BYTES),
      chunkSizeBytes: parsePositiveInt(env.RELAY_CHUNK_SIZE_BYTES, CHUNK_SIZE_BYTES),
      ipMaxRequestsPerMinute: parsePositiveInt(env.RELAY_IP_RPM, 600),
      machineMaxRequestsPerMinute: parsePositiveInt(env.RELAY_MACHINE_RPM, 1_200),
      registrationMaxRequestsPerHour: parsePositiveInt(env.RELAY_REGISTRATION_MAX_PER_HOUR, 10),
      registrationWindowMs: parsePositiveInt(env.RELAY_REGISTRATION_WINDOW_MS, 60 * 60_000),
      wsUpgradeMaxRequestsPerMinute: parsePositiveInt(env.RELAY_WS_UPGRADE_RPM, 60),
      pairingMaxRequestsPerWindow: parsePositiveInt(env.RELAY_PAIRING_MAX_REQ, 20),
      pairingWindowMs: parsePositiveInt(env.RELAY_PAIRING_WINDOW_MS, 10 * 60_000),
      pairingLockoutThreshold: parsePositiveInt(env.RELAY_PAIRING_LOCKOUT_THRESHOLD, 10),
      pairingLockoutDurationMs: parsePositiveInt(env.RELAY_PAIRING_LOCKOUT_MS, 15 * 60_000),
    },
    enableLogs: parseBool(env.RELAY_LOGS, true),
  };
}
