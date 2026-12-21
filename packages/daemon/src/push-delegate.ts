/**
 * Centralized Push Delegate + DevAlertMonitor + LiveActivityMonitor for `@ax-devstudio/daemon`.
 *
 * - `RelayPushClient`: sends APNs alert & Live Activity payloads to `@ax-devstudio/relay-push`
 *   either over the active outbound `RelayTunnelClient` (`push_send` frame) or via
 *   `POST <relayUrl>/v1/push/send` with `Authorization: Bearer <machineSecret>` + `X-Machine-Id`.
 *   Automatically clears invalidated tokens (`shouldClearToken: true`) from `AppDeviceStore`.
 * - `DevAlertMonitor`: watches `DevHub.subscribeSummaries()`, detects new `DEV_PERM`, `DEV_ASK`,
 *   error stops, and turn completions, and suppresses duplicate pushes when `hasActiveStream(deviceId)` is true!
 * - `LiveActivityMonitor`: tracks `POST /m/v1/app/dev/activity` & `/end` tokens (persisted to `activities.json`)
 *   and pushes Live Activity `update` / `end` payloads with Swift `Date` epoch (`2001-01-01`).
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isHeadlessSummary, type DevHub, type DevSessionSummary } from '@ax-devstudio/core';
import type { RelayPushResult, RelayTunnelClient } from './relay-client.js';
import type { AppDeviceStore } from './storage.js';

const APPLE_EPOCH_OFFSET = 978_307_200;
const REG_TTL_MS = 8 * 3600_000;
const MAX_ACTIVITY_REGS = 64;

export interface AlertPushInput {
  token: string;
  environment: 'development' | 'production';
  topic: string;
  category: 'DEV_PERM' | 'DEV_ASK' | 'AX_CARD' | 'AX_OPEN';
  collapseId?: string;
  interruptionLevel?: 'passive' | 'active' | 'time-sensitive' | 'critical';
  threadId?: string;
  alert: { title: string; subtitle?: string; body: string };
  data?: Record<string, unknown>;
}

export interface LiveActivityPushInput {
  token: string;
  environment: 'development' | 'production';
  topic: string;
  event: 'update' | 'end';
  collapseId?: string;
  contentState: Record<string, unknown>;
  dismissalDate?: number;
  alert?: { title: string; body: string; sound?: string };
}

export interface NotificationPreferences {
  notifyChat: boolean;
  notifyApprovals: boolean;
  notifySessionDone: boolean;
}

export interface RelayPushClientOptions {
  relayUrl?: string;
  machineId?: string;
  machineSecret?: string;
  tunnel?: RelayTunnelClient;
  devices?: AppDeviceStore;
  fetchImpl?: typeof fetch;
  getNotificationPrefs?: () => NotificationPreferences;
  onLog?: (line: string) => void;
}

export class RelayPushClient {
  private readonly fetchImpl: typeof fetch;
  private tunnel?: RelayTunnelClient;
  private relayUrl?: string;
  private machineId?: string;
  private machineSecret?: string;

  constructor(private readonly opts: RelayPushClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.tunnel = opts.tunnel;
    this.relayUrl = opts.relayUrl;
    this.machineId = opts.machineId;
    this.machineSecret = opts.machineSecret;
  }

  setTunnel(tunnel: RelayTunnelClient | undefined): void {
    this.tunnel = tunnel;
  }

  setRelayConfig(config: { relayUrl?: string; machineId?: string; machineSecret?: string }): void {
    this.relayUrl = config.relayUrl;
    if (config.machineId !== undefined) this.machineId = config.machineId;
    if (config.machineSecret !== undefined) this.machineSecret = config.machineSecret;
  }

  get enabled(): boolean {
    return Boolean(this.tunnel?.isConnected || (this.relayUrl && this.machineId && this.machineSecret));
  }

  async sendAlert(input: AlertPushInput, deviceId?: string): Promise<RelayPushResult> {
    const prefs = this.opts.getNotificationPrefs?.();
    if (prefs && !prefs.notifyChat) {
      const kind = typeof input.data?.kind === 'string' ? input.data.kind : '';
      if (input.category === 'AX_CARD' || kind === 'latte_chat' || kind === 'chat') {
        return { ok: true, status: 204, reason: 'muted_by_settings', shouldClearToken: false };
      }
    }
    const payload: Record<string, unknown> = {
      kind: 'alert',
      token: input.token,
      environment: input.environment,
      topic: input.topic,
      category: input.category,
      ...(input.collapseId ? { collapseId: input.collapseId } : {}),
      ...(input.interruptionLevel ? { interruptionLevel: input.interruptionLevel } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      alert: input.alert,
      ...(input.data ? { data: input.data } : {}),
    };
    return this.dispatch(payload, deviceId, input.token);
  }

  async sendLiveActivity(input: LiveActivityPushInput): Promise<RelayPushResult> {
    const payload: Record<string, unknown> = {
      kind: 'liveactivity',
      token: input.token,
      environment: input.environment,
      topic: input.topic,
      event: input.event,
      timestamp: Math.floor(Date.now() / 1000),
      ...(input.collapseId ? { collapseId: input.collapseId } : {}),
      ...(input.dismissalDate !== undefined ? { dismissalDate: input.dismissalDate } : {}),
      contentState: input.contentState,
      ...(input.alert ? { alert: input.alert } : {}),
    };
    return this.dispatch(payload);
  }

  private async dispatch(payload: Record<string, unknown>, deviceId?: string, token?: string): Promise<RelayPushResult> {
    let result: RelayPushResult;
    if (this.tunnel?.isConnected) {
      try {
        result = await this.tunnel.sendPushOverTunnel(payload);
      } catch (err) {
        result = await this.dispatchHttp(payload).catch(() => ({
          ok: false,
          status: 503,
          reason: err instanceof Error ? err.message : 'tunnel_push_failed',
          shouldClearToken: false,
        }));
      }
    } else {
      result = await this.dispatchHttp(payload);
    }

    if (result.shouldClearToken && deviceId && token && this.opts.devices) {
      await this.opts.devices.clearPush(deviceId, token).catch(() => undefined);
    }
    return result;
  }

  private async dispatchHttp(payload: Record<string, unknown>): Promise<RelayPushResult> {
    if (!this.relayUrl || !this.machineId || !this.machineSecret) {
      return { ok: false, status: 503, reason: 'relay_not_configured', shouldClearToken: false };
    }
    const base = this.relayUrl.trim().replace(/\/+$/, '');
    const res = await this.fetchImpl(`${base}/v1/push/send`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.machineSecret}`,
        'X-Machine-Id': this.machineId,
      },
      body: JSON.stringify({ ...payload, machineId: this.machineId }),
    });
    const parsed = (await res.json().catch(() => ({}))) as Partial<RelayPushResult>;
    return {
      ok: Boolean(parsed.ok ?? res.ok),
      status: Number(parsed.status ?? res.status),
      shouldClearToken: Boolean(parsed.shouldClearToken),
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
      ...(typeof parsed.apnsId === 'string' ? { apnsId: parsed.apnsId } : {}),
      ...(typeof parsed.dryRun === 'boolean' ? { dryRun: parsed.dryRun } : {}),
    };
  }
}

/* ============================================================================
 *  DevAlertMonitor — DEV_PERM, DEV_ASK, error, done alerts
 * ========================================================================== */

function devCollapseId(kind: 'wait' | 'end' | 'ask', sessionId: string): string {
  return `dev-${kind}:${crypto.createHash('sha1').update(sessionId).digest('hex').slice(0, 16)}`;
}

function waitingLineOf(w: NonNullable<DevSessionSummary['waiting']>): string {
  const what = w.kind === 'proposal' ? `하위 세션 제안: ${w.title}` : w.kind === 'owner_ask' ? `질문: ${w.title}` : w.title;
  const line = what.replace(/\s+/g, ' ').trim().slice(0, 80);
  return w.count > 1 ? `${line} 외 ${w.count - 1}건` : line;
}

function shortTitle(s: DevSessionSummary): string {
  const t = (s.title || s.repoName || '개발 세션').replace(/\s+/g, ' ').trim();
  const chars = Array.from(t);
  return chars.length > 40 ? `${chars.slice(0, 39).join('')}…` : t;
}

interface SeenSession {
  status: DevSessionSummary['status'];
  runningSince?: number;
  perms: Set<string>;
  asks: Set<string>;
  lastDoneAt?: number;
}

export interface DevAlertMonitorOptions {
  hub: DevHub;
  devices: AppDeviceStore;
  push: RelayPushClient;
  hasActiveStream: (deviceId: string) => boolean;
  getNotificationPrefs?: () => NotificationPreferences;
  minTurnMs?: number;
  doneGapMs?: number;
  now?: () => number;
}

export class DevAlertMonitor {
  private readonly seen = new Map<string, SeenSession>();
  private off?: () => void;
  private readonly now: () => number;
  private readonly minTurnMs: number;
  private readonly doneGapMs: number;

  constructor(private readonly opts: DevAlertMonitorOptions) {
    this.now = opts.now ?? Date.now;
    this.minTurnMs = opts.minTurnMs ?? 20_000;
    this.doneGapMs = opts.doneGapMs ?? 5 * 60_000;
  }

  start(): void {
    if (this.off) return;
    this.off = this.opts.hub.subscribeSummaries((s) => {
      void this.onSummary(s).catch(() => undefined);
    });
  }

  stop(): void {
    this.off?.();
    this.off = undefined;
  }

  async onSummary(s: DevSessionSummary): Promise<void> {
    if (isHeadlessSummary(s)) return;
    const now = this.now();
    const prev = this.seen.get(s.id);
    const running = s.status === 'running' || s.status === 'reviewing';
    const wasRunning = prev ? prev.status === 'running' || prev.status === 'reviewing' : false;

    const entry: SeenSession = prev ?? {
      status: s.status,
      perms: new Set<string>(),
      asks: new Set<string>(),
    };

    if (!wasRunning && running) entry.runningSince = now;

    const prefs = this.opts.getNotificationPrefs?.();
    const allowApprovals = prefs?.notifyApprovals ?? true;
    const allowSessionDone = prefs?.notifySessionDone ?? true;

    // 1. Permission / Owner Ask wait alerts
    if (s.waiting?.id) {
      const wid = s.waiting.id;
      if (s.waiting.kind === 'owner_ask') {
        if (!entry.asks.has(wid)) {
          entry.asks.add(wid);
          if (allowApprovals) {
            await this.broadcastAlert({
              category: 'DEV_ASK',
              collapseId: devCollapseId('ask', s.id),
              interruptionLevel: 'time-sensitive',
              threadId: s.id,
              alert: {
                title: `질문 · ${shortTitle(s)}`,
                body: waitingLineOf(s.waiting),
              },
              data: { devSession: s.id, askId: wid, kind: 'dev_ask' },
            });
          }
        }
      } else if (s.waiting.kind === 'proposal') {
        if (!entry.perms.has(wid)) {
          entry.perms.add(wid);
          if (allowApprovals) {
            await this.broadcastAlert({
              category: 'AX_OPEN',
              collapseId: devCollapseId('wait', s.id),
              interruptionLevel: 'time-sensitive',
              threadId: s.id,
              alert: {
                title: `제안 확인 · ${shortTitle(s)}`,
                body: waitingLineOf(s.waiting),
              },
              data: { devSession: s.id, proposalId: wid, kind: 'dev_proposal' },
            });
          }
        }
      } else if (!entry.perms.has(wid)) {
        entry.perms.add(wid);
        if (allowApprovals) {
          await this.broadcastAlert({
            category: 'DEV_PERM',
            collapseId: devCollapseId('wait', s.id),
            interruptionLevel: 'time-sensitive',
            threadId: s.id,
            alert: {
              title: `승인 대기중 · ${shortTitle(s)}`,
              body: waitingLineOf(s.waiting),
            },
            data: { devSession: s.id, permId: wid, kind: 'dev_perm' },
          });
        }
      }
    }

    // 2. Running -> Error or Done transitions
    if (wasRunning && !running) {
      const errored = s.status === 'error' || (s.status === 'idle' && s.lastTurnStatus === 'error');
      const stopped = s.lastTurnStatus === 'stopped';
      if (errored) {
        if (allowSessionDone) {
          await this.broadcastAlert({
            category: 'AX_OPEN',
            collapseId: devCollapseId('end', s.id),
            interruptionLevel: 'time-sensitive',
            threadId: s.id,
            alert: {
              title: `세션이 오류로 멈췄어요 · ${shortTitle(s)}`,
              body: (s.lastLine || '실행 중 오류가 발생했어요.').slice(0, 180),
            },
            data: { devSession: s.id, kind: 'dev_error' },
          });
        }
      } else if (!stopped) {
        const ranMs = entry.runningSince !== undefined ? now - entry.runningSince : this.minTurnMs;
        const sinceLastDone = entry.lastDoneAt !== undefined ? now - entry.lastDoneAt : Infinity;
        if (ranMs >= this.minTurnMs && sinceLastDone >= this.doneGapMs) {
          entry.lastDoneAt = now;
          if (allowSessionDone) {
            await this.broadcastAlert({
              category: 'AX_OPEN',
              collapseId: devCollapseId('end', s.id),
              interruptionLevel: 'active',
              threadId: s.id,
              alert: {
                title: `작업을 끝냈어요 · ${shortTitle(s)}`,
                body: (s.lastLine || '작업이 완료됐어요.').slice(0, 180),
              },
              data: { devSession: s.id, kind: 'dev_done' },
            });
          }
        }
      }
      delete entry.runningSince;
    }

    entry.status = s.status;
    this.seen.set(s.id, entry);
    if (this.seen.size > 500) {
      const oldest = this.seen.keys().next().value;
      if (oldest) this.seen.delete(oldest);
    }
  }

  private async broadcastAlert(input: Omit<AlertPushInput, 'token' | 'environment' | 'topic'>): Promise<void> {
    if (!this.opts.push.enabled) return;
    const devices = await this.opts.devices.listActive();
    for (const d of devices) {
      if (!d.push) continue;
      // Suppress duplicate push while the client has an active foreground SSE stream!
      if (this.opts.hasActiveStream(d.id)) continue;
      await this.opts.push
        .sendAlert(
          {
            ...input,
            token: d.push.token,
            environment: d.push.environment,
            topic: d.push.topic,
          },
          d.id,
        )
        .catch(() => undefined);
    }
  }
}

/* ============================================================================
 *  LiveActivityMonitor — iOS Live Activity APNs updates
 * ========================================================================== */

export interface ActivityRegistration {
  deviceId: string;
  sessionId: string;
  token: string;
  environment: 'development' | 'production';
  topic: string;
  title: string;
  vendor: string;
  startedAt: number;
  lastKey?: string;
  at: number;
}

export interface LiveActivityMonitorOptions {
  hub: DevHub;
  devices: AppDeviceStore;
  push: RelayPushClient;
  file?: string;
  now?: () => number;
}

export class LiveActivityMonitor {
  private readonly regs = new Map<string, ActivityRegistration>();
  private readonly running = new Map<string, boolean>();
  private off?: () => void;
  private readonly now: () => number;

  constructor(private readonly opts: LiveActivityMonitorOptions) {
    this.now = opts.now ?? Date.now;
    this.load();
  }

  async register(
    deviceId: string,
    input: { sessionId: string; token: string; title?: string; vendor?: string; startedAt?: number },
  ): Promise<boolean> {
    const dev = await this.opts.devices.byId(deviceId);
    if (!dev || dev.revokedAt || !dev.push) return false;
    const topic = dev.push.topic.endsWith('.push-type.liveactivity')
      ? dev.push.topic
      : `${dev.push.topic}.push-type.liveactivity`;
    const now = this.now();
    this.regs.set(input.token, {
      deviceId,
      sessionId: input.sessionId,
      token: input.token,
      environment: dev.push.environment,
      topic,
      title: (input.title ?? '').trim() || 'Dev Session',
      vendor: (input.vendor ?? '').trim() || 'claude',
      startedAt: input.startedAt && Number.isFinite(input.startedAt) ? Math.floor(input.startedAt) : Math.floor(now / 1000),
      at: now,
    });
    while (this.regs.size > MAX_ACTIVITY_REGS) {
      const oldest = this.regs.keys().next().value;
      if (oldest) this.regs.delete(oldest);
    }
    this.ensureSubscribed();
    await this.persist();
    return true;
  }

  unregister(deviceId: string, sessionId?: string): void {
    let changed = false;
    for (const [tok, reg] of this.regs) {
      if (reg.deviceId === deviceId && (!sessionId || reg.sessionId === sessionId)) {
        this.regs.delete(tok);
        changed = true;
      }
    }
    if (changed) {
      if (this.regs.size === 0) this.stop();
      void this.persist();
    }
  }

  stop(): void {
    this.off?.();
    this.off = undefined;
  }

  private ensureSubscribed(): void {
    if (this.off) return;
    this.off = this.opts.hub.subscribeSummaries((s) => {
      void this.onSummary(s).catch(() => undefined);
    });
  }

  async onSummary(s: DevSessionSummary): Promise<void> {
    const isRun = s.status === 'running' || s.status === 'reviewing';
    this.running.set(s.id, isRun);
    let runningCount = 0;
    for (const v of this.running.values()) if (v) runningCount++;

    const errored = s.status === 'error' || (s.status === 'idle' && s.lastTurnStatus === 'error');
    const waiting = errored ? undefined : s.waiting;
    const status = errored ? 'error' : waiting ? 'waiting' : s.status === 'idle' ? 'done' : 'running';
    const ended = status === 'done' || status === 'error';

    for (const [tok, reg] of [...this.regs]) {
      if (reg.sessionId !== s.id) continue;
      const line = waiting
        ? waitingLineOf(waiting)
        : errored
          ? '오류로 멈췄어요'
          : (s.lastLine || '').slice(0, 120);
      const stateKey = `${status}|${line}|${runningCount}|${waiting?.count ?? 0}`;
      if (reg.lastKey === stateKey) continue;
      reg.lastKey = stateKey;

      const contentState: Record<string, unknown> = {
        title: s.title || reg.title,
        vendor: reg.vendor,
        status,
        line,
        runningCount: Math.max(1, runningCount),
        approvals: waiting?.count ?? 0,
        startedAt: reg.startedAt - APPLE_EPOCH_OFFSET,
        ...(waiting ? { waitingLine: waitingLineOf(waiting) } : {}),
      };

      const res = await this.opts.push
        .sendLiveActivity({
          token: reg.token,
          environment: reg.environment,
          topic: reg.topic,
          event: ended ? 'end' : 'update',
          collapseId: `la:${crypto.createHash('sha1').update(s.id).digest('hex').slice(0, 16)}`,
          contentState,
          ...(ended ? { dismissalDate: Math.floor(this.now() / 1000) + 120 } : {}),
        })
        .catch(() => ({ ok: false, status: 500, shouldClearToken: false }));

      if (ended || res.shouldClearToken) {
        this.regs.delete(tok);
      }
    }
    if (this.regs.size === 0) this.stop();
    await this.persist();
  }

  private load(): void {
    if (!this.opts.file) return;
    try {
      const raw = JSON.parse(fsSync.readFileSync(this.opts.file, 'utf8')) as { activities?: ActivityRegistration[] };
      const cutoff = this.now() - REG_TTL_MS;
      for (const r of raw.activities ?? []) {
        if (!r?.token || !r.deviceId || !r.sessionId || r.at < cutoff) continue;
        this.regs.set(r.token, r);
      }
      if (this.regs.size > 0) this.ensureSubscribed();
    } catch {
      /* absent or unreadable */
    }
  }

  private async persist(): Promise<void> {
    if (!this.opts.file) return;
    try {
      await fs.mkdir(path.dirname(this.opts.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.opts.file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ activities: [...this.regs.values()] }, null, 2), { mode: 0o600 });
      await fs.rename(tmp, this.opts.file);
    } catch {
      /* non-fatal */
    }
  }
}
