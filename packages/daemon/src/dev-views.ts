/**
 * View handlers matching the Apple `StudioCore` / `ax-v2` `/m/v1/app/views/*` contract.
 */
import { randomBytes } from 'node:crypto';
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEV_ACTIONS,
  defaultReviewerFor,
  devModels,
  getLiveModelCatalog,
  isAllowedRepoPath,
  MODEL_ACCOUNTS,
  recommendOrchestrationTeam,
  refreshLiveModelCatalog,
  type DevHub,
  type DevSessionDetail,
  type DevTool,
} from '@ax-devstudio/core';
import {
  DEFAULT_SAFE_FILE_MAX_BYTES,
  FILE_VIEWER_MAX_BYTES,
  isBlockedSecretPath,
  safeReadRepoFile,
} from './latte-bridge.js';
import {
  DaemonHttpError,
  type AppDeviceStore,
  type DaemonSettings,
  type DevOrgStore,
  type LocalTelemetryStore,
} from './storage.js';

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

const intParam = (q: URLSearchParams, name: string): number | undefined => {
  const raw = q.get(name);
  return raw !== null && /^\d{1,7}$/.test(raw) ? Number(raw) : undefined;
};

function getHubModels(hub: DevHub, userHome: string) {
  const codexEnabled = typeof hub.isCodexEnabled === 'function' ? hub.isCodexEnabled() : undefined;
  const codexModel = typeof hub.codexConfiguredModel === 'function' ? hub.codexConfiguredModel() : undefined;
  return devModels(userHome, {
    ...(codexEnabled !== undefined ? { codexEnabled } : {}),
    ...(codexModel !== undefined ? { codexModel } : {}),
  });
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
  return drop ? { ...d, turns: turns.slice(drop), firstIndex: d.firstIndex + drop, hasMore: true } : { ...d, turns };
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

export function createDevStudioView(
  hub: DevHub,
  userHome = os.homedir(),
  getSettings?: () => Pick<DaemonSettings, 'defaultAutoOrchestrate' | 'defaultWorktree'> | undefined,
): DaemonView {
  const getModels = () => getHubModels(hub, userHome);

  return {
    name: 'devstudio',
    version: 2,
    actions: [...DEV_ACTIONS, 'attention', 'pingHosts', 'projectSave', 'projectDelete', 'projectSetMain', 'cleanupChildren', 'refreshModels'],
    async read(q) {
      const updatedAtField = q.get('fresh') === '1'
        ? { updatedAt: (await refreshLiveModelCatalog({ userHome, force: true })).updatedAt }
        : {};
      const hostOpt = q.get('host') ? { host: q.get('host')! } : {};

      if (q.get('attention') === '1') return (await hub.attention(hostOpt)) as unknown as Record<string, unknown>;
      if (q.get('asks') === '1' || q.get('asks') === 'open') return { asks: await hub.asks(hostOpt), models: getModels(), ...updatedAtField };
      if (q.get('fanouts') === '1') return { fanouts: await hub.fanouts(), models: getModels(), ...updatedAtField };
      const fanoutId = q.get('fanout')?.trim();
      if (fanoutId) return { ...(await hub.fanoutCompare(fanoutId)), models: getModels(), ...updatedAtField };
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
      if (sessionId) {
        const pageOpts = {
          ...(intParam(q, 'before') !== undefined ? { before: intParam(q, 'before') } : {}),
          ...(intParam(q, 'limit') !== undefined ? { limit: intParam(q, 'limit') } : {}),
        };
        if (subId) {
          const session = await hub.subagent(sessionId, subId, pageOpts);
          if (!session) throw new DaemonHttpError(404, 'not_found', '하위 에이전트를 찾지 못했어요.');
          return { session: capDetailTools(session), models: getModels(), ...updatedAtField };
        }
        const session = await hub.detail(sessionId, { ...pageOpts, ...(q.get('peek') === '1' ? { peek: true } : {}) });
        if (!session) throw new DaemonHttpError(404, 'not_found', '세션을 찾지 못했어요.');
        const models = getModels();
        const recommendedTeam = recommendOrchestrationTeam(models);
        const enriched = {
          ...capDetailTools(session),
          ...(!session.parentId && !session.confined
            ? { autoOrchestrate: session.autoOrchestrate !== false, recommendedTeam: session.recommendedTeam ?? recommendedTeam }
            : {}),
        };
        return { session: enriched, models, recommendedTeam, suggestedReviewer: defaultReviewerFor(session.model).id, ...updatedAtField };
      }

      const limit = intParam(q, 'limit');
      const v1 = limit === undefined && !q.get('_platform') && !q.get('cursor');
      const list = await hub.list({
        ...(limit !== undefined ? { limit } : {}),
        ...(v1 ? { all: true } : {}),
        ...Object.fromEntries(['cursor', 'q', 'source', 'host', 'repo', 'project'].flatMap((k) => (q.get(k) ? [[k, q.get(k)!]] : []))),
        ...(q.get('internal') === '1' ? { internal: true } : {}),
        ...(q.get('headless') === '1' ? { headless: true } : {}),
        ...(q.get('all') === '1' ? { hidden: true } : {}),
      });
      const models = getModels();
      return { ...list, models, recommendedTeam: recommendOrchestrationTeam(models), ...updatedAtField };
    },
    async act(action, body) {
      if (action === 'refreshModels') {
        const snapshot = await refreshLiveModelCatalog({ userHome, force: true });
        const models = getModels();
        return { ok: true, models, recommendedTeam: recommendOrchestrationTeam(models), updatedAt: snapshot.updatedAt, sources: snapshot.sources };
      }
      let effectiveBody = body;
      if (action === 'create' || action === 'start') {
        const s = getSettings?.();
        if (s) {
          const repoPath = typeof body.repoPath === 'string' ? body.repoPath.trim() : '';
          const hasGitRepo = Boolean(repoPath && fsSync.existsSync(path.join(repoPath, '.git')));
          const applyWorktree = body.worktree === undefined ? (s.defaultWorktree ? (hasGitRepo ? true : undefined) : false) : undefined;
          effectiveBody = {
            ...body,
            ...(body.autoOrchestrate === undefined ? { autoOrchestrate: s.defaultAutoOrchestrate } : {}),
            ...(applyWorktree !== undefined ? { worktree: applyWorktree } : {}),
          };
        }
      }
      return { ok: true, ...(await hub.act(action, effectiveBody)) };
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

function trimmedQuery(q: URLSearchParams, keys: readonly string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) {
    const v = q.get(k)?.trim();
    if (v) out[k === 'session' ? 'sessionId' : k] = v;
  }
  return out;
}

export function createDevPrsView(hub: DevHub): DaemonView {
  return {
    name: 'devprs',
    version: 1,
    async read(q) {
      const opts = trimmedQuery(q, ['session', 'repo', 'host']);
      return { prs: opts.sessionId || opts.repo ? await hub.prs(opts) : [] };
    },
  };
}

export function createDevIssuesView(hub: DevHub): DaemonView {
  return {
    name: 'devissues',
    version: 1,
    async read(q) {
      const opts = trimmedQuery(q, ['session', 'repo', 'host', 'state', 'q']);
      if (!opts.sessionId && !opts.repo) return { issues: [], linearEnabled: false };
      return (await hub.issues(opts)) as unknown as Record<string, unknown>;
    },
  };
}

function periodRange(period: string | null): { label: string; sinceMs: number; untilMs: number } {
  const now = Date.now();
  if (period === 'day' || period === '1d' || period === '24h') {
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    return { label: 'day', sinceMs: start.getTime(), untilMs: now };
  }
  if (period === '30d' || period === 'month') return { label: '30d', sinceMs: now - 30 * 86_400_000, untilMs: now };
  return { label: '7d', sinceMs: now - 7 * 86_400_000, untilMs: now };
}

export function createUsageView(hub: DevHub, telemetry: LocalTelemetryStore): DaemonView {
  return {
    name: 'usage',
    version: 2,
    async read(q) {
      const { label, sinceMs, untilMs } = periodRange(q.get('period'));
      const batch = await hub.usage({ since: new Date(sinceMs), until: new Date(untilMs) }).catch(() => ({ events: [], hosts: [] }));

      const totals = { turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estUsd: 0, estKrw: 0 };
      const byVendor = new Map<string, { vendor: string; turns: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; estUsd: number; estKrw: number }>();
      const bySession = new Map<string, { sessionId: string; turns: number; inputTokens: number; outputTokens: number; estUsd: number; estKrw: number }>();

      const add = (t: { turns: number; inputTokens: number; outputTokens: number; estUsd: number; estKrw: number; cacheReadTokens?: number }, ev: (typeof batch.events)[number], turns: number) => {
        t.turns += turns;
        t.inputTokens += ev.inputTokens;
        t.outputTokens += ev.outputTokens;
        t.estUsd += ev.costUsd;
        t.estKrw += ev.estKrw;
        if ('cacheReadTokens' in t && t.cacheReadTokens !== undefined) t.cacheReadTokens += ev.cacheReadTokens;
      };

      for (const ev of batch.events) {
        const turns = typeof ev.turns === 'number' && Number.isFinite(ev.turns) && ev.turns > 0 ? ev.turns : 1;
        add(totals, ev, turns);
        const v = byVendor.get(ev.vendor) ?? { vendor: ev.vendor, turns: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, estUsd: 0, estKrw: 0 };
        add(v, ev, turns);
        byVendor.set(ev.vendor, v);
        if (ev.sessionId) {
          const s = bySession.get(ev.sessionId) ?? { sessionId: ev.sessionId, turns: 0, inputTokens: 0, outputTokens: 0, estUsd: 0, estKrw: 0 };
          add(s, ev, turns);
          bySession.set(ev.sessionId, s);
        }
      }

      const snapshots = telemetry.latestSnapshots();
      const liveLimits = hub.latestRateLimits();
      const byAccount = MODEL_ACCOUNTS.map((acct) => {
        const five = snapshots.find((s) => s.account === acct.id && s.window === 'five_hour');
        const seven = snapshots.find((s) => s.account === acct.id && s.window === 'seven_day');
        const live = liveLimits.find((r) => r.account === acct.id);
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
        totals: { ...totals, estUsd: Math.round(totals.estUsd * 10_000) / 10_000, estKrw: Math.round(totals.estKrw * 100) / 100 },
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
    async read(q) {
      const snapshot = q.get('fresh') === '1' ? await refreshLiveModelCatalog({ userHome, force: true }) : getLiveModelCatalog();
      const models = getHubModels(hub, userHome);
      const nowIso = new Date().toISOString();
      return {
        models,
        recommendedTeam: recommendOrchestrationTeam(models),
        accounts: MODEL_ACCOUNTS,
        purposeLabels: {},
        updatedAt: snapshot?.updatedAt ?? nowIso,
        dynamic: true,
        ...(snapshot ? { sources: snapshot.sources } : {}),
        generatedAt: nowIso,
      };
    },
  };
}

export interface OpenedFileHandle {
  repoRoot: string;
  relPath: string;
  name: string;
  size: number;
  contentType: string;
  deviceId: string;
  local: boolean;
  expiresAt: number;
}

const MIME_BY_EXT: Record<string, string> = {
  '.ts': 'text/plain; charset=utf-8', '.tsx': 'text/plain; charset=utf-8', '.txt': 'text/plain; charset=utf-8',
  '.swift': 'text/plain; charset=utf-8', '.py': 'text/plain; charset=utf-8', '.go': 'text/plain; charset=utf-8', '.rs': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8', '.md': 'text/markdown; charset=utf-8',
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8', '.yml': 'text/yaml; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.svg': 'image/svg+xml', '.pdf': 'application/pdf',
};

export function guessContentType(name: string): string {
  return MIME_BY_EXT[path.extname(name).toLowerCase()] ?? 'application/octet-stream';
}

export function isBinaryContent(buf: Buffer, contentType: string): boolean {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if ((mime.startsWith('image/') && mime !== 'image/svg+xml') || mime.startsWith('audio/') || mime.startsWith('video/') || mime === 'application/pdf' || mime === 'application/zip' || mime === 'application/gzip') {
    return true;
  }
  const sampleLen = Math.min(buf.length, 8192);
  if (sampleLen === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!;
    if (b === 0) return true;
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) suspicious++;
  }
  return suspicious / sampleLen > 0.3;
}

const allowedWorkspaceRoots = (userHome: string, extraRoots: string[] = []): string[] => [
  ...new Set([
    ...(userHome ? [path.resolve(userHome, 'dev'), path.resolve(userHome, 'projects')] : []),
    ...extraRoots.filter(Boolean).map((r) => path.resolve(r)),
  ]),
];

async function resolveRootForPath(absPath: string, userHome: string, extraRoots: string[] = []): Promise<{ root: string; relPath: string } | null> {
  const resolved = path.resolve(absPath);
  const roots = allowedWorkspaceRoots(userHome, extraRoots);
  for (const r of roots) {
    if (resolved === r || resolved.startsWith(`${r}${path.sep}`)) return { root: r, relPath: path.relative(r, resolved) };
  }
  const realTarget = await fs.realpath(resolved).catch(() => null);
  if (!realTarget) return null;
  for (const r of roots) {
    const realRoot = await fs.realpath(r).catch(() => null);
    if (realRoot && (realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`))) {
      return { root: realRoot, relPath: path.relative(realRoot, realTarget) };
    }
  }
  return null;
}

const OPEN_FILE_TTL_MS = 15 * 60_000;
const MAX_OPEN_FILES = 200;

export function createFilesView(opts: {
  userHome: string;
  extraRoots?: string[];
  maxBytes?: number;
  openMaxBytes?: number;
  openTokens: Map<string, OpenedFileHandle>;
}): DaemonView {
  const maxBytes = opts.maxBytes ?? DEFAULT_SAFE_FILE_MAX_BYTES;
  const openMaxBytes = opts.openMaxBytes ?? FILE_VIEWER_MAX_BYTES;
  const extraRoots = opts.extraRoots ?? [];

  return {
    name: 'files',
    version: 1,
    actions: ['open'],
    async read(q) {
      const repoParam = q.get('repo')?.trim();
      const pathParam = q.get('path')?.trim();

      if (repoParam && pathParam) {
        const res = await safeReadRepoFile(repoParam, pathParam, { userHome: opts.userHome, extraRoots, maxBytes });
        const contentType = guessContentType(res.name);
        const base = { path: res.realTarget, relPath: res.relPath, name: res.name, size: res.size, contentType };
        return isBinaryContent(res.bytes, contentType) ? { ...base, binary: true } : { ...base, content: res.bytes.toString('utf8') };
      }

      if (pathParam) {
        const absDir = path.resolve(pathParam);
        if (!isAllowedRepoPath(absDir, opts.userHome, extraRoots)) {
          throw new DaemonHttpError(403, 'forbidden_root', '허용된 작업 공간 밖의 폴더에는 접근할 수 없어요.');
        }
        const realDir = await fs.realpath(absDir).catch(() => {
          throw new DaemonHttpError(404, 'not_found', '폴더를 찾지 못했어요.');
        });
        if (!isAllowedRepoPath(realDir, opts.userHome, extraRoots)) {
          throw new DaemonHttpError(403, 'forbidden_root', '허용된 작업 공간 밖의 폴더에는 접근할 수 없어요.');
        }
        const items: Array<{ name: string; path: string; isDir: boolean; size?: number }> = [];
        for (const entry of await fs.readdir(realDir, { withFileTypes: true })) {
          if (items.length >= 200) break;
          if (entry.name === '.git' || entry.name === 'node_modules') continue;
          const full = path.join(realDir, entry.name);
          if (isBlockedSecretPath(entry.name, full)) continue;
          if (entry.isSymbolicLink()) {
            try {
              const target = await fs.realpath(full);
              if (!target.startsWith(`${realDir}${path.sep}`) || isBlockedSecretPath(entry.name, target)) continue;
              const st = await fs.stat(target);
              items.push({ name: entry.name, path: full, isDir: st.isDirectory(), ...(st.isFile() ? { size: st.size } : {}) });
            } catch {
              continue;
            }
          } else if (entry.isDirectory()) {
            items.push({ name: entry.name, path: full, isDir: true });
          } else if (entry.isFile()) {
            const st = await fs.stat(full).catch(() => null);
            items.push({ name: entry.name, path: full, isDir: false, ...(st ? { size: st.size } : {}) });
          }
        }
        return { path: realDir, items };
      }

      const existing: Array<{ name: string; path: string; isDir: boolean }> = [];
      for (const r of allowedWorkspaceRoots(opts.userHome, extraRoots)) {
        const st = await fs.stat(r).catch(() => null);
        if (st?.isDirectory()) existing.push({ name: path.basename(r), path: r, isDir: true });
      }
      return { roots: existing.map((x) => x.path), items: existing };
    },

    async act(action, body, caller) {
      if (action !== 'open') throw new DaemonHttpError(404, 'not_found', '알 수 없는 파일 동작이에요.');
      const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
      const rawRepo = typeof body.repo === 'string' ? body.repo.trim() : '';
      if (!rawPath) throw new DaemonHttpError(400, 'invalid_path', '열 파일 경로를 알려 주세요.');

      let repoRoot = rawRepo;
      let relPath = rawPath;
      if (!rawRepo) {
        const resolved = await resolveRootForPath(rawPath, opts.userHome, extraRoots);
        if (!resolved?.relPath) throw new DaemonHttpError(403, 'forbidden_root', '허용된 작업 공간 밖의 파일은 열 수 없어요.');
        repoRoot = resolved.root;
        relPath = resolved.relPath;
      }

      const file = await safeReadRepoFile(repoRoot, relPath, { userHome: opts.userHome, extraRoots, maxBytes: openMaxBytes });
      const now = Date.now();
      for (const [k, v] of opts.openTokens) if (v.expiresAt <= now) opts.openTokens.delete(k);
      while (opts.openTokens.size >= MAX_OPEN_FILES) {
        const oldest = opts.openTokens.keys().next().value;
        if (oldest) opts.openTokens.delete(oldest);
      }

      const token = `mac_${randomBytes(18).toString('base64url')}`;
      const contentType = guessContentType(file.name);
      opts.openTokens.set(token, {
        repoRoot: file.realRoot,
        relPath: file.relPath,
        name: file.name,
        size: file.size,
        contentType,
        deviceId: caller.deviceId,
        local: caller.local,
        expiresAt: now + OPEN_FILE_TTL_MS,
      });
      return { url: `files/${token}`, name: file.name, size: file.size, contentType };
    },
  };
}

export function createDevicesView(devices: AppDeviceStore): DaemonView {
  return {
    name: 'devices',
    version: 1,
    async read(_q, caller) {
      return {
        devices: (await devices.listActive()).map((d) => ({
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
