/**
 * View handlers matching the Apple `StudioCore` / `ax-v2` `/m/v1/app/views/*` contract:
 * - `views/devstudio` (+ `POST views/devstudio/<action>`)
 * - `views/devorg` (+ `POST views/devorg/set`)
 * - `views/devprs`
 * - `views/devissues`
 * - `views/usage`
 * - `views/models`
 * - `views/devices`
 */
import os from 'node:os';
import {
  DEV_ACTIONS,
  defaultReviewerFor,
  devModels,
  MODEL_ACCOUNTS,
  type DevHub,
  type DevSessionDetail,
  type DevTool,
} from '@ax-devstudio/core';
import { DaemonHttpError, type AppDeviceStore, type DevOrgStore, type LocalTelemetryStore } from './storage.js';

export interface DaemonCaller {
  deviceId: string;
  deviceName: string;
  local: boolean;
}

export interface DaemonView {
  name: string;
  version: number;
  actions?: string[];
  read(q: URLSearchParams, caller: DaemonCaller): Promise<Record<string, unknown>>;
  act?(action: string, body: Record<string, unknown>, caller: DaemonCaller): Promise<Record<string, unknown>>;
}

function intParam(q: URLSearchParams, name: string): number | undefined {
  const raw = q.get(name);
  return raw !== null && /^\d{1,7}$/.test(raw) ? Number(raw) : undefined;
}

export const TOOL_TEXT_CAP = 400;
export const PAGE_BYTE_BUDGET = 140_000;

export function capTool(t: DevTool): DevTool & { truncated?: true } {
  const over = (v?: string) => typeof v === 'string' && v.length > TOOL_TEXT_CAP;
  if (!over(t.input) && !over(t.output)) return t;
  return {
    ...t,
    ...(over(t.input) ? { input: `${t.input!.slice(0, TOOL_TEXT_CAP)}…` } : {}),
    ...(over(t.output) ? { output: `${t.output!.slice(0, TOOL_TEXT_CAP)}…` } : {}),
    truncated: true,
  };
}

export function capDetailTools<T extends DevSessionDetail>(d: T, budget = PAGE_BYTE_BUDGET): T {
  const turns = d.turns.map((t) => (t.tools?.length ? { ...t, tools: t.tools.map(capTool) } : t));
  const sizes = turns.map((t) => Buffer.byteLength(JSON.stringify(t)));
  let total = sizes.reduce((a, b) => a + b, 0);
  let drop = 0;
  while (total > budget && drop < turns.length - 1) total -= sizes[drop++]!;
  if (!drop) return { ...d, turns };
  return { ...d, turns: turns.slice(drop), firstIndex: d.firstIndex + drop, hasMore: true };
}

async function findTool(hub: DevHub, sessionId: string, toolId: string, subId?: string): Promise<DevTool | null> {
  let before: number | undefined;
  for (let i = 0; i < 100; i++) {
    const o = { limit: 400, ...(before !== undefined ? { before } : {}) };
    const d = subId ? await hub.subagent(sessionId, subId, o) : await hub.detail(sessionId, { ...o, peek: true });
    if (!d) return null;
    for (const t of d.turns) for (const x of t.tools ?? []) if (x.id === toolId) return x;
    if (!d.hasMore || d.firstIndex <= 0) return null;
    before = d.firstIndex;
  }
  return null;
}

export function createDevStudioView(hub: DevHub, userHome = os.homedir()): DaemonView {
  const getModels = () => {
    const codexEnabled = typeof hub.isCodexEnabled === 'function' ? hub.isCodexEnabled() : undefined;
    const codexModel = typeof hub.codexConfiguredModel === 'function' ? hub.codexConfiguredModel() : undefined;
    return devModels(userHome, {
      ...(codexEnabled !== undefined ? { codexEnabled } : {}),
      ...(codexModel !== undefined ? { codexModel } : {}),
    });
  };

  return {
    name: 'devstudio',
    version: 2,
    actions: [...DEV_ACTIONS, 'attention', 'pingHosts', 'projectSave', 'projectDelete', 'projectSetMain', 'cleanupChildren'],
    async read(q) {
      if (q.get('attention') === '1') {
        return (await hub.attention({ ...(q.get('host') ? { host: q.get('host')! } : {}) })) as unknown as Record<string, unknown>;
      }
      const asksQuery = q.get('asks');
      if (asksQuery === '1' || asksQuery === 'open') {
        const asks = await hub.asks({ ...(q.get('host') ? { host: q.get('host')! } : {}) });
        return { asks, models: getModels() };
      }
      if (q.get('fanouts') === '1') {
        const fanouts = await hub.fanouts();
        return { fanouts, models: getModels() };
      }
      const fanoutId = q.get('fanout')?.trim();
      if (fanoutId) {
        const cmp = await hub.fanoutCompare(fanoutId);
        return { ...cmp, models: getModels() };
      }
      const diffId = q.get('diff')?.trim();
      if (diffId) return (await hub.diff(diffId)) as unknown as Record<string, unknown>;

      const sessionId = q.get('session')?.trim();
      const subId = q.get('subagent')?.trim();
      const toolId = q.get('tool')?.trim();
      if (sessionId && toolId) {
        const tool = await findTool(hub, sessionId, toolId, subId || undefined);
        if (!tool) throw new DaemonHttpError(404, 'not_found', '도구 호출을 찾지 못했어요.');
        return { tool };
      }
      if (sessionId && subId) {
        const before = intParam(q, 'before');
        const limit = intParam(q, 'limit');
        const session = await hub.subagent(sessionId, subId, {
          ...(before !== undefined ? { before } : {}),
          ...(limit !== undefined ? { limit } : {}),
        });
        if (!session) throw new DaemonHttpError(404, 'not_found', '하위 에이전트를 찾지 못했어요.');
        return { session: capDetailTools(session), models: getModels() };
      }
      if (sessionId) {
        const before = intParam(q, 'before');
        const limit = intParam(q, 'limit');
        const peek = q.get('peek') === '1';
        const session = await hub.detail(sessionId, {
          ...(before !== undefined ? { before } : {}),
          ...(limit !== undefined ? { limit } : {}),
          ...(peek ? { peek: true } : {}),
        });
        if (!session) throw new DaemonHttpError(404, 'not_found', '세션을 찾지 못했어요.');
        return {
          session: capDetailTools(session),
          models: getModels(),
          suggestedReviewer: defaultReviewerFor(session.model).id,
        };
      }

      const limit = intParam(q, 'limit');
      const v1 = limit === undefined && !q.get('_platform') && !q.get('cursor');
      const list = await hub.list({
        ...(limit !== undefined ? { limit } : {}),
        ...(v1 ? { all: true } : {}),
        ...(q.get('cursor') ? { cursor: q.get('cursor')! } : {}),
        ...(q.get('q') ? { q: q.get('q')! } : {}),
        ...(q.get('source') ? { source: q.get('source')! } : {}),
        ...(q.get('host') ? { host: q.get('host')! } : {}),
        ...(q.get('repo') ? { repo: q.get('repo')! } : {}),
        ...(q.get('project') ? { project: q.get('project')! } : {}),
        ...(q.get('internal') === '1' ? { internal: true } : {}),
        ...(q.get('headless') === '1' ? { headless: true } : {}),
        ...(q.get('all') === '1' ? { hidden: true } : {}),
      });
      return { ...list, models: getModels() };
    },
    async act(action, body) {
      return { ok: true, ...(await hub.act(action, body)) };
    },
  };
}

export function createDevOrgView(store: DevOrgStore): DaemonView {
  return {
    name: 'devorg',
    version: 1,
    actions: ['set'],
    async read() {
      return { ...(await store.read()) } as unknown as Record<string, unknown>;
    },
    async act(action, body) {
      if (action !== 'set') throw new DaemonHttpError(404, 'not_found', '알 수 없는 동작이에요.');
      const res = await store.update(body);
      return { ok: true, ...res.org, ...(res.folderId ? { folderId: res.folderId } : {}) };
    },
  };
}

export function createDevPrsView(hub: DevHub): DaemonView {
  return {
    name: 'devprs',
    version: 1,
    async read(q) {
      const sessionId = q.get('session')?.trim();
      const repo = q.get('repo')?.trim();
      const host = q.get('host')?.trim();
      if (!sessionId && !repo) return { prs: [] };
      const prs = await hub.prs({
        ...(sessionId ? { sessionId } : {}),
        ...(repo ? { repo } : {}),
        ...(host ? { host } : {}),
      });
      return { prs };
    },
  };
}

export function createDevIssuesView(hub: DevHub): DaemonView {
  return {
    name: 'devissues',
    version: 1,
    async read(q) {
      const sessionId = q.get('session')?.trim();
      const repo = q.get('repo')?.trim();
      const host = q.get('host')?.trim();
      const state = q.get('state')?.trim();
      const search = q.get('q')?.trim();
      if (!sessionId && !repo) return { issues: [], linearEnabled: false };
      return (await hub.issues({
        ...(sessionId ? { sessionId } : {}),
        ...(repo ? { repo } : {}),
        ...(host ? { host } : {}),
        ...(state ? { state } : {}),
        ...(search ? { q: search } : {}),
      })) as unknown as Record<string, unknown>;
    },
  };
}

function periodRange(period: string | null): { label: string; sinceMs: number; untilMs: number } {
  const now = Date.now();
  switch (period) {
    case 'day':
    case '1d':
    case '24h': {
      const start = new Date();
      start.setHours(0, 0, 0, 0);
      return { label: 'day', sinceMs: start.getTime(), untilMs: now };
    }
    case '30d':
    case 'month':
      return { label: '30d', sinceMs: now - 30 * 86_400_000, untilMs: now };
    case '7d':
    case 'week':
    default:
      return { label: '7d', sinceMs: now - 7 * 86_400_000, untilMs: now };
  }
}

export function createUsageView(hub: DevHub, telemetry: LocalTelemetryStore): DaemonView {
  return {
    name: 'usage',
    version: 2,
    async read(q) {
      const { label, sinceMs, untilMs } = periodRange(q.get('period'));
      const batch = await hub.usage({ since: new Date(sinceMs), until: new Date(untilMs) }).catch(() => ({
        events: [],
        hosts: [],
      }));

      let totalInput = 0;
      let totalOutput = 0;
      let totalCacheRead = 0;
      let totalEstUsd = 0;
      let totalEstKrw = 0;
      const byVendor = new Map<string, { vendor: string; turns: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; estUsd: number; estKrw: number }>();
      const bySession = new Map<string, { sessionId: string; turns: number; inputTokens: number; outputTokens: number; estUsd: number; estKrw: number }>();

      for (const ev of batch.events) {
        totalInput += ev.inputTokens;
        totalOutput += ev.outputTokens;
        totalCacheRead += ev.cacheReadTokens;
        totalEstUsd += ev.costUsd;
        totalEstKrw += ev.estKrw;

        const v = byVendor.get(ev.vendor) ?? {
          vendor: ev.vendor,
          turns: 0,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          estUsd: 0,
          estKrw: 0,
        };
        v.turns += 1;
        v.inputTokens += ev.inputTokens;
        v.outputTokens += ev.outputTokens;
        v.cacheReadTokens += ev.cacheReadTokens;
        v.estUsd += ev.costUsd;
        v.estKrw += ev.estKrw;
        byVendor.set(ev.vendor, v);

        if (ev.sessionId) {
          const s = bySession.get(ev.sessionId) ?? {
            sessionId: ev.sessionId,
            turns: 0,
            inputTokens: 0,
            outputTokens: 0,
            estUsd: 0,
            estKrw: 0,
          };
          s.turns += 1;
          s.inputTokens += ev.inputTokens;
          s.outputTokens += ev.outputTokens;
          s.estUsd += ev.costUsd;
          s.estKrw += ev.estKrw;
          bySession.set(ev.sessionId, s);
        }
      }

      const snapshots = telemetry.latestSnapshots();
      const liveLimits = hub.latestRateLimits();

      const byAccount = MODEL_ACCOUNTS.map((acct) => {
        const five = snapshots.find((s) => s.account === acct.id && s.window === 'five_hour');
        const seven = snapshots.find((s) => s.account === acct.id && s.window === 'seven_day');
        const live = liveLimits.find((r) => r.account === acct.id || r.vendor === acct.vendor);
        return {
          account: acct.id,
          vendor: acct.vendor,
          label: acct.label,
          ...(five ? { fiveHour: { utilization: five.utilization, resetsAt: five.resetsAt, estimated: five.estimated } } : {}),
          ...(seven ? { sevenDay: { utilization: seven.utilization, resetsAt: seven.resetsAt, estimated: seven.estimated } } : {}),
          ...(live?.status ? { status: live.status } : {}),
        };
      });

      return {
        period: label,
        since: new Date(sinceMs).toISOString(),
        until: new Date(untilMs).toISOString(),
        totals: {
          turns: batch.events.length,
          inputTokens: totalInput,
          outputTokens: totalOutput,
          cacheReadTokens: totalCacheRead,
          estUsd: Math.round(totalEstUsd * 10_000) / 10_000,
          estKrw: Math.round(totalEstKrw * 100) / 100,
        },
        byVendor: [...byVendor.values()],
        bySession: [...bySession.values()],
        byAccount,
        rateLimits: liveLimits,
        generatedAt: new Date().toISOString(),
      };
    },
  };
}

export function createModelsView(hub: DevHub, userHome = os.homedir()): DaemonView {
  return {
    name: 'models',
    version: 1,
    async read() {
      const codexEnabled = typeof hub.isCodexEnabled === 'function' ? hub.isCodexEnabled() : undefined;
      const codexModel = typeof hub.codexConfiguredModel === 'function' ? hub.codexConfiguredModel() : undefined;
      const models = devModels(userHome, {
        ...(codexEnabled !== undefined ? { codexEnabled } : {}),
        ...(codexModel !== undefined ? { codexModel } : {}),
      });
      return {
        models,
        accounts: MODEL_ACCOUNTS,
        purposeLabels: {},
        generatedAt: new Date().toISOString(),
      };
    },
  };
}

export function createDevicesView(devices: AppDeviceStore): DaemonView {
  return {
    name: 'devices',
    version: 1,
    async read(_q, caller) {
      const list = await devices.listActive();
      return {
        devices: list.map((d) => ({
          id: d.id,
          name: d.name,
          platform: d.platform,
          ...(d.appVersion ? { appVersion: d.appVersion } : {}),
          ...(d.lastSeenAt ? { lastSeenAt: d.lastSeenAt } : {}),
          pushRegistered: Boolean(d.push),
          current: d.id === caller.deviceId,
        })),
      };
    },
  };
}
