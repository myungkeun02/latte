/**
 * Centralized Push Delegate + DevAlertMonitor + LiveActivityMonitor for `@ax-devstudio/daemon`.
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import { isHeadlessSummary, type DevHub, type DevSessionSummary } from '@ax-devstudio/core';
import type { RelayPushResult, RelayTunnelClient } from './relay-client.js';
import { atomicWriteJson, type AppDeviceStore } from './storage.js';

const APPLE_EPOCH_OFFSET = 978_307_200;
const REG_TTL_MS = 8 * 3600_000;
const MAX_ACTIVITY_REGS = 64;
export const DEFAULT_PUSH_HTTP_TIMEOUT_MS = 10_000;

const sha1Short = (s: string) => crypto.createHash('sha1').update(s).digest('hex').slice(0, 16);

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

export interface BackgroundPushInput {
  token: string;
  environment: 'development' | 'production';
  topic: string;
  collapseId?: string;
  priority?: 5 | 10;
  data?: Record<string, unknown>;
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
  httpTimeoutMs?: number;
  getNotificationPrefs?: () => NotificationPreferences;
  onLog?: (line: string) => void;
}

export class RelayPushClient {
  private readonly fetchImpl: typeof fetch;
  private readonly httpTimeoutMs: number;
  private tunnel?: RelayTunnelClient;
  private relayUrl?: string;
  private machineId?: string;
  private machineSecret?: string;

  constructor(private readonly opts: RelayPushClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.httpTimeoutMs =
      opts.httpTimeoutMs !== undefined && Number.isFinite(opts.httpTimeoutMs) && opts.httpTimeoutMs > 0
        ? opts.httpTimeoutMs
        : DEFAULT_PUSH_HTTP_TIMEOUT_MS;
    this.tunnel = opts.tunnel;
    this.relayUrl = opts.relayUrl;
    this.machineId = opts.machineId;
    this.machineSecret = opts.machineSecret;
  }

  setTunnel(tunnel: RelayTunnelClient | undefined): void { this.tunnel = tunnel; }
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
    const { collapseId, interruptionLevel, threadId, data, ...base } = input;
    return this.dispatch(
      {
        kind: 'alert',
        ...base,
        ...(collapseId ? { collapseId } : {}),
        ...(interruptionLevel ? { interruptionLevel } : {}),
        ...(threadId ? { threadId } : {}),
        ...(data ? { data } : {}),
      },
      deviceId,
      input.token,
    );
  }

  async sendLiveActivity(input: LiveActivityPushInput): Promise<RelayPushResult> {
    const { collapseId, dismissalDate, alert, ...base } = input;
    return this.dispatch({
      kind: 'liveactivity',
      ...base,
      timestamp: Math.floor(Date.now() / 1000),
      ...(collapseId ? { collapseId } : {}),
      ...(dismissalDate !== undefined ? { dismissalDate } : {}),
      ...(alert ? { alert } : {}),
    });
  }

  async sendBackground(input: BackgroundPushInput, deviceId?: string): Promise<RelayPushResult> {
    const { collapseId, priority, data, ...base } = input;
    return this.dispatch(
      {
        kind: 'background',
        ...base,
        ...(collapseId ? { collapseId } : {}),
        ...(priority !== undefined ? { priority } : {}),
        ...(data ? { data } : {}),
      },
      deviceId,
      input.token,
    );
  }

  private async dispatch(payload: Record<string, unknown>, deviceId?: string, token?: string): Promise<RelayPushResult> {
    let result: RelayPushResult;
    if (this.tunnel?.isConnected) {
      try {
        result = await this.tunnel.sendPushOverTunnel(payload);
      } catch (err) {
        const httpRes = await this.dispatchHttp(payload);
        result =
          !httpRes.ok && httpRes.reason === 'relay_not_configured'
            ? { ok: false, status: 503, reason: err instanceof Error ? err.message : 'tunnel_push_failed', shouldClearToken: false }
            : httpRes;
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
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort(new Error(`http_push_timeout (${this.httpTimeoutMs}ms)`));
    }, this.httpTimeoutMs);
    timer.unref?.();

    let res: Response;
    let rawText: string;
    try {
      res = await this.fetchImpl(`${this.relayUrl.trim().replace(/\/+$/, '')}/v1/push/send`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${this.machineSecret}`,
          'X-Machine-Id': this.machineId,
        },
        body: JSON.stringify({ ...payload, machineId: this.machineId }),
        signal: controller.signal,
      });
      rawText = await res.text();
    } catch (err) {
      if (timedOut || (err instanceof Error && err.name === 'TimeoutError')) {
        return { ok: false, status: 504, reason: 'http_push_timeout', shouldClearToken: false };
      }
      if (controller.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
        return { ok: false, status: 503, reason: 'http_push_aborted', shouldClearToken: false };
      }
      const detail = err instanceof Error && err.message ? err.message : 'network_error';
      return { ok: false, status: 503, reason: `http_push_error:${detail}`, shouldClearToken: false };
    } finally {
      clearTimeout(timer);
    }

    let parsed: Record<string, unknown> | null = null;
    let parseFailed = false;
    try {
      const json: unknown = JSON.parse(rawText);
      if (json && typeof json === 'object' && !Array.isArray(json)) {
        parsed = json as Record<string, unknown>;
      } else {
        parseFailed = true;
      }
    } catch {
      parseFailed = true;
    }

    if (!res.ok) {
      const serverReason =
        typeof parsed?.reason === 'string' && parsed.reason.trim()
          ? parsed.reason.trim()
          : typeof parsed?.error === 'string' && parsed.error.trim()
            ? parsed.error.trim()
            : undefined;
      const status = typeof parsed?.status === 'number' && Number.isFinite(parsed.status) ? parsed.status : res.status;
      return {
        ok: false,
        status,
        reason: serverReason ? `http_${res.status}:${serverReason}` : `http_${res.status}`,
        shouldClearToken: Boolean(parsed?.shouldClearToken),
        ...(typeof parsed?.retryAfterSec === 'number' && Number.isFinite(parsed.retryAfterSec)
          ? { retryAfterSec: parsed.retryAfterSec }
          : {}),
      };
    }

    if (parseFailed || !parsed) {
      return { ok: false, status: 502, reason: 'invalid_json_response', shouldClearToken: false };
    }

    const parsedStatus = typeof parsed.status === 'number' && Number.isFinite(parsed.status) ? parsed.status : res.status;
    return {
      ok: typeof parsed.ok === 'boolean' ? parsed.ok : res.ok,
      status: parsedStatus,
      shouldClearToken: Boolean(parsed.shouldClearToken),
      ...(typeof parsed.reason === 'string' ? { reason: parsed.reason } : {}),
      ...(typeof parsed.apnsId === 'string' ? { apnsId: parsed.apnsId } : {}),
      ...(typeof parsed.dryRun === 'boolean' ? { dryRun: parsed.dryRun } : {}),
      ...(typeof parsed.retryAfterSec === 'number' && Number.isFinite(parsed.retryAfterSec)
        ? { retryAfterSec: parsed.retryAfterSec }
        : {}),
    };
  }
}

/* ============================================================================
 *  DevAlertMonitor — DEV_PERM, DEV_ASK, error, done alerts
 * ========================================================================== */

function waitingLineOf(w: NonNullable<DevSessionSummary['waiting']>): string {
  const what = w.kind === 'proposal' ? `하위 세션 제안: ${w.title}` : w.kind === 'owner_ask' ? `질문: ${w.title}` : w.title;
  const line = what.replace(/\s+/g, ' ').trim().slice(0, 80);
  return w.count > 1 ? `${line} 외 ${w.count - 1}건` : line;
}

function shortTitle(s: DevSessionSummary): string {
  const chars = Array.from((s.title || s.repoName || '개발 세션').replace(/\s+/g, ' ').trim());
  return chars.length > 40 ? `${chars.slice(0, 39).join('')}…` : chars.join('');
}

interface SeenSession {
  status: DevSessionSummary['status'];
  runningSince?: number;
  perms: Set<string>;
  asks: Set<string>;
  lastDoneAt?: number;
  activeWaitingCollapseId?: string;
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
    if (!this.off) this.off = this.opts.hub.subscribeSummaries((s) => { void this.onSummary(s).catch(() => undefined); });
  }

  stop(): void { this.off?.(); this.off = undefined; }

  async onSummary(s: DevSessionSummary): Promise<void> {
    if (isHeadlessSummary(s)) return;
    const now = this.now();
    const prev = this.seen.get(s.id);
    const running = s.status === 'running' || s.status === 'reviewing';
    const wasRunning = prev ? prev.status === 'running' || prev.status === 'reviewing' : false;
    const entry: SeenSession = prev ?? { status: s.status, perms: new Set(), asks: new Set() };
    if (!wasRunning && running) entry.runningSince = now;

    const prefs = this.opts.getNotificationPrefs?.();
    const allowApprovals = prefs?.notifyApprovals ?? true;
    const allowSessionDone = prefs?.notifySessionDone ?? true;

    if (s.waiting?.id) {
      const wid = s.waiting.id;
      const spec =
        s.waiting.kind === 'owner_ask'
          ? { set: entry.asks, category: 'DEV_ASK' as const, ck: 'ask', prefix: '질문', idKey: 'askId', kind: 'dev_ask' }
          : s.waiting.kind === 'proposal'
            ? { set: entry.perms, category: 'AX_OPEN' as const, ck: 'wait', prefix: '제안 확인', idKey: 'proposalId', kind: 'dev_proposal' }
            : { set: entry.perms, category: 'DEV_PERM' as const, ck: 'wait', prefix: '승인 대기중', idKey: 'permId', kind: 'dev_perm' };
      const collapseId = `dev-${spec.ck}:${sha1Short(s.id)}`;
      if (entry.activeWaitingCollapseId && entry.activeWaitingCollapseId !== collapseId) {
        const staleCollapseId = entry.activeWaitingCollapseId;
        entry.activeWaitingCollapseId = undefined;
        await this.broadcastDismiss(staleCollapseId, s.id);
      }
      if (!spec.set.has(wid)) {
        spec.set.add(wid);
        if (allowApprovals) {
          const sent = await this.broadcastAlert({
            category: spec.category,
            collapseId,
            interruptionLevel: 'time-sensitive',
            threadId: s.id,
            alert: { title: `${spec.prefix} · ${shortTitle(s)}`, body: waitingLineOf(s.waiting) },
            data: { devSession: s.id, [spec.idKey]: wid, kind: spec.kind },
          });
          if (sent) entry.activeWaitingCollapseId = collapseId;
        }
      }
    } else if (entry.activeWaitingCollapseId) {
      const collapseId = entry.activeWaitingCollapseId;
      entry.activeWaitingCollapseId = undefined;
      await this.broadcastDismiss(collapseId, s.id);
    }

    if (wasRunning && !running) {
      const errored = s.status === 'error' || (s.status === 'idle' && s.lastTurnStatus === 'error');
      const stopped = s.lastTurnStatus === 'stopped';
      if (errored) {
        if (allowSessionDone) {
          await this.broadcastAlert({
            category: 'AX_OPEN',
            collapseId: `dev-end:${sha1Short(s.id)}`,
            interruptionLevel: 'time-sensitive',
            threadId: s.id,
            alert: { title: `세션이 오류로 멈췄어요 · ${shortTitle(s)}`, body: (s.lastLine || '실행 중 오류가 발생했어요.').slice(0, 180) },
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
              collapseId: `dev-end:${sha1Short(s.id)}`,
              interruptionLevel: 'active',
              threadId: s.id,
              alert: { title: `작업을 끝냈어요 · ${shortTitle(s)}`, body: (s.lastLine || '작업이 완료됐어요.').slice(0, 180) },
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

  private async broadcastAlert(input: Omit<AlertPushInput, 'token' | 'environment' | 'topic'>): Promise<boolean> {
    if (!this.opts.push.enabled) return false;
    let sentAny = false;
    for (const d of await this.opts.devices.listActive()) {
      if (!d.push || this.opts.hasActiveStream(d.id)) continue;
      sentAny = true;
      await this.opts.push.sendAlert({ ...input, token: d.push.token, environment: d.push.environment, topic: d.push.topic }, d.id).catch(() => undefined);
    }
    return sentAny;
  }

  private async broadcastDismiss(collapseId: string, devSession: string): Promise<void> {
    if (!this.opts.push.enabled) return;
    for (const d of await this.opts.devices.listActive()) {
      if (!d.push) continue;
      await this.opts.push
        .sendBackground(
          {
            token: d.push.token,
            environment: d.push.environment,
            topic: d.push.topic,
            collapseId,
            data: { action: 'dismiss', collapseId, devSession },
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

  async register(deviceId: string, input: { sessionId: string; token: string; title?: string; vendor?: string; startedAt?: number }): Promise<boolean> {
    const dev = await this.opts.devices.byId(deviceId);
    if (!dev || dev.revokedAt || !dev.push) return false;
    const topic = dev.push.topic.endsWith('.push-type.liveactivity') ? dev.push.topic : `${dev.push.topic}.push-type.liveactivity`;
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
      if (reg.deviceId === deviceId && (!sessionId || reg.sessionId === sessionId)) { this.regs.delete(tok); changed = true; }
    }
    if (changed) {
      if (this.regs.size === 0) this.stop();
      void this.persist();
    }
  }

  stop(): void { this.off?.(); this.off = undefined; }

  private ensureSubscribed(): void {
    if (!this.off) this.off = this.opts.hub.subscribeSummaries((s) => { void this.onSummary(s).catch(() => undefined); });
  }

  async onSummary(s: DevSessionSummary): Promise<void> {
    this.running.set(s.id, s.status === 'running' || s.status === 'reviewing');
    let runningCount = 0;
    for (const v of this.running.values()) if (v) runningCount++;

    const errored = s.status === 'error' || (s.status === 'idle' && s.lastTurnStatus === 'error');
    const waiting = errored ? undefined : s.waiting;
    const status = errored ? 'error' : waiting ? 'waiting' : s.status === 'idle' ? 'done' : 'running';
    const ended = status === 'done' || status === 'error';

    for (const [tok, reg] of [...this.regs]) {
      if (reg.sessionId !== s.id) continue;
      const line = waiting ? waitingLineOf(waiting) : errored ? '오류로 멈췄어요' : (s.lastLine || '').slice(0, 120);
      const stateKey = `${status}|${line}|${runningCount}|${waiting?.count ?? 0}`;
      if (reg.lastKey === stateKey) continue;
      reg.lastKey = stateKey;

      const res = await this.opts.push
        .sendLiveActivity({
          token: reg.token,
          environment: reg.environment,
          topic: reg.topic,
          event: ended ? 'end' : 'update',
          collapseId: `la:${sha1Short(s.id)}`,
          contentState: {
            title: s.title || reg.title,
            vendor: reg.vendor,
            status,
            line,
            runningCount: Math.max(1, runningCount),
            approvals: waiting?.count ?? 0,
            startedAt: reg.startedAt - APPLE_EPOCH_OFFSET,
            ...(waiting ? { waitingLine: waitingLineOf(waiting) } : {}),
          },
          ...(ended ? { dismissalDate: Math.floor(this.now() / 1000) + 120 } : {}),
        })
        .catch(() => ({ ok: false, status: 500, shouldClearToken: false }));

      if (ended || res.shouldClearToken) this.regs.delete(tok);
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
        if (r?.token && r.deviceId && r.sessionId && r.at >= cutoff) this.regs.set(r.token, r);
      }
      if (this.regs.size > 0) this.ensureSubscribed();
    } catch { /* absent or unreadable */ }
  }

  private async persist(): Promise<void> {
    if (!this.opts.file) return;
    await atomicWriteJson(this.opts.file, { activities: [...this.regs.values()] }).catch(() => undefined);
  }
}
