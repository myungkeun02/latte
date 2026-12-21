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

export function createDevStudioView(
  hub: DevHub,
  userHome = os.homedir(),
  getSettings?: () => Pick<DaemonSettings, 'defaultAutoOrchestrate' | 'defaultWorktree'> | undefined,
): DaemonView {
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
    actions: [...DEV_ACTIONS, 'attention', 'pingHosts', 'projectSave', 'projectDelete', 'projectSetMain', 'cleanupChildren', 'refreshModels'],
    async read(q) {
      let refreshedAt: string | undefined;
      if (q.get('fresh') === '1') {
        const snapshot = await refreshLiveModelCatalog({ userHome, force: true });
        refreshedAt = snapshot.updatedAt;
      }
      const updatedAtField = refreshedAt ? { updatedAt: refreshedAt } : {};

      if (q.get('attention') === '1') {
        return (await hub.attention({ ...(q.get('host') ? { host: q.get('host')! } : {}) })) as unknown as Record<string, unknown>;
      }
      const asksQuery = q.get('asks');
      if (asksQuery === '1' || asksQuery === 'open') {
        const asks = await hub.asks({ ...(q.get('host') ? { host: q.get('host')! } : {}) });
        return { asks, models: getModels(), ...updatedAtField };
      }
      if (q.get('fanouts') === '1') {
        const fanouts = await hub.fanouts();
        return { fanouts, models: getModels(), ...updatedAtField };
      }
      const fanoutId = q.get('fanout')?.trim();
      if (fanoutId) {
        const cmp = await hub.fanoutCompare(fanoutId);
        return { ...cmp, models: getModels(), ...updatedAtField };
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
        return { session: capDetailTools(session), models: getModels(), ...updatedAtField };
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
        const models = getModels();
        const recommendedTeam = recommendOrchestrationTeam(models);
        const enriched = {
          ...capDetailTools(session),
          ...(!session.parentId && !session.confined
            ? {
                autoOrchestrate: session.autoOrchestrate !== false,
                recommendedTeam: session.recommendedTeam ?? recommendedTeam,
              }
            : {}),
        };
        return {
          session: enriched,
          models,
          recommendedTeam,
          suggestedReviewer: defaultReviewerFor(session.model).id,
          ...updatedAtField,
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
      const models = getModels();
      const recommendedTeam = recommendOrchestrationTeam(models);
      return { ...list, models, recommendedTeam, ...updatedAtField };
    },
    async act(action, body) {
      if (action === 'refreshModels') {
        const snapshot = await refreshLiveModelCatalog({ userHome, force: true });
        const models = getModels();
        return {
          ok: true,
          models,
          recommendedTeam: recommendOrchestrationTeam(models),
          updatedAt: snapshot.updatedAt,
          sources: snapshot.sources,
        };
      }
      let effectiveBody = body;
      if (action === 'create' || action === 'start') {
        const s = getSettings?.();
        if (s) {
          const repoPath = typeof body.repoPath === 'string' ? body.repoPath.trim() : '';
          const hasGitRepo = Boolean(repoPath && fsSync.existsSync(path.join(repoPath, '.git')));
          const applyWorktree =
            body.worktree === undefined
              ? s.defaultWorktree
                ? hasGitRepo
                  ? true
                  : undefined
                : false
              : undefined;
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

      let totalTurns = 0;
      let totalInput = 0;
      let totalOutput = 0;
      let totalCacheRead = 0;
      let totalEstUsd = 0;
      let totalEstKrw = 0;
      const byVendor = new Map<string, { vendor: string; turns: number; inputTokens: number; outputTokens: number; cacheReadTokens: number; estUsd: number; estKrw: number }>();
      const bySession = new Map<string, { sessionId: string; turns: number; inputTokens: number; outputTokens: number; estUsd: number; estKrw: number }>();

      for (const ev of batch.events) {
        const evTurns = typeof ev.turns === 'number' && Number.isFinite(ev.turns) && ev.turns > 0 ? ev.turns : 1;
        totalTurns += evTurns;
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
        v.turns += evTurns;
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
          s.turns += evTurns;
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
        totals: {
          turns: totalTurns,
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
    async read(q) {
      let snapshot = getLiveModelCatalog();
      if (q.get('fresh') === '1') {
        snapshot = await refreshLiveModelCatalog({ userHome, force: true });
      }
      const codexEnabled = typeof hub.isCodexEnabled === 'function' ? hub.isCodexEnabled() : undefined;
      const codexModel = typeof hub.codexConfiguredModel === 'function' ? hub.codexConfiguredModel() : undefined;
      const models = devModels(userHome, {
        ...(codexEnabled !== undefined ? { codexEnabled } : {}),
        ...(codexModel !== undefined ? { codexModel } : {}),
      });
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
  '.ts': 'text/plain; charset=utf-8',
  '.tsx': 'text/plain; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.swift': 'text/plain; charset=utf-8',
  '.py': 'text/plain; charset=utf-8',
  '.go': 'text/plain; charset=utf-8',
  '.rs': 'text/plain; charset=utf-8',
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.yaml': 'text/yaml; charset=utf-8',
  '.yml': 'text/yaml; charset=utf-8',
  '.csv': 'text/csv; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.pdf': 'application/pdf',
};

export function guessContentType(name: string): string {
  const ext = path.extname(name).toLowerCase();
  return MIME_BY_EXT[ext] ?? 'application/octet-stream';
}

export function isBinaryContent(buf: Buffer, contentType: string): boolean {
  const mime = contentType.split(';')[0]?.trim().toLowerCase() ?? '';
  if (
    (mime.startsWith('image/') && mime !== 'image/svg+xml') ||
    mime.startsWith('audio/') ||
    mime.startsWith('video/') ||
    mime === 'application/pdf' ||
    mime === 'application/zip' ||
    mime === 'application/gzip'
  ) {
    return true;
  }
  const sampleLen = Math.min(buf.length, 8192);
  if (sampleLen === 0) return false;
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = buf[i]!;
    if (b === 0) return true;
    if (b < 0x09 || (b > 0x0d && b < 0x20 && b !== 0x1b)) {
      suspicious++;
    }
  }
  return suspicious / sampleLen > 0.3;
}

function allowedWorkspaceRoots(userHome: string, extraRoots: string[] = []): string[] {
  const raw = [
    ...(userHome ? [path.resolve(userHome, 'dev'), path.resolve(userHome, 'projects')] : []),
    ...extraRoots.filter(Boolean).map((r) => path.resolve(r)),
  ];
  return [...new Set(raw)];
}

async function resolveRootForPath(
  absPath: string,
  userHome: string,
  extraRoots: string[] = [],
): Promise<{ root: string; relPath: string } | null> {
  const resolved = path.resolve(absPath);
  const roots = allowedWorkspaceRoots(userHome, extraRoots);
  for (const r of roots) {
    if (resolved === r || resolved.startsWith(`${r}${path.sep}`)) {
      return { root: r, relPath: path.relative(r, resolved) };
    }
  }
  // Fallback comparing realpaths (handles macOS /var -> /private/var)
  let realTarget: string;
  try {
    realTarget = await fs.realpath(resolved);
  } catch {
    return null;
  }
  for (const r of roots) {
    try {
      const realRoot = await fs.realpath(r);
      if (realTarget === realRoot || realTarget.startsWith(`${realRoot}${path.sep}`)) {
        return { root: realRoot, relPath: path.relative(realRoot, realTarget) };
      }
    } catch {
      /* ignore missing root */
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

      // Single file preview when both repo & path are provided
      if (repoParam && pathParam) {
        const res = await safeReadRepoFile(repoParam, pathParam, {
          userHome: opts.userHome,
          extraRoots,
          maxBytes,
        });
        const contentType = guessContentType(res.name);
        if (isBinaryContent(res.bytes, contentType)) {
          return {
            path: res.realTarget,
            relPath: res.relPath,
            name: res.name,
            size: res.size,
            contentType,
            binary: true,
          };
        }
        return {
          path: res.realTarget,
          relPath: res.relPath,
          name: res.name,
          size: res.size,
          contentType,
          content: res.bytes.toString('utf8'),
        };
      }

      // Directory listing when ?path=<dir> is provided
      if (pathParam) {
        const absDir = path.resolve(pathParam);
        if (!isAllowedRepoPath(absDir, opts.userHome, extraRoots)) {
          throw new DaemonHttpError(403, 'forbidden_root', '허용된 작업 공간 밖의 폴더에는 접근할 수 없어요.');
        }
        let realDir: string;
        try {
          realDir = await fs.realpath(absDir);
        } catch {
          throw new DaemonHttpError(404, 'not_found', '폴더를 찾지 못했어요.');
        }
        if (!isAllowedRepoPath(realDir, opts.userHome, extraRoots)) {
          throw new DaemonHttpError(403, 'forbidden_root', '허용된 작업 공간 밖의 폴더에는 접근할 수 없어요.');
        }
        const entries = await fs.readdir(realDir, { withFileTypes: true });
        const items: Array<{ name: string; path: string; isDir: boolean; size?: number }> = [];
        for (const entry of entries) {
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

      // Default: return existing allowed workspace roots
      const roots = allowedWorkspaceRoots(opts.userHome, extraRoots);
      const existing: Array<{ name: string; path: string; isDir: boolean }> = [];
      for (const r of roots) {
        try {
          const st = await fs.stat(r);
          if (st.isDirectory()) existing.push({ name: path.basename(r), path: r, isDir: true });
        } catch {
          /* ignore non-existent root */
        }
      }
      return { roots: existing.map((x) => x.path), items: existing };
    },

    async act(action, body, caller) {
      if (action !== 'open') {
        throw new DaemonHttpError(404, 'not_found', '알 수 없는 파일 동작이에요.');
      }
      const rawPath = typeof body.path === 'string' ? body.path.trim() : '';
      const rawRepo = typeof body.repo === 'string' ? body.repo.trim() : '';
      if (!rawPath) {
        throw new DaemonHttpError(400, 'invalid_path', '열 파일 경로를 알려 주세요.');
      }

      let repoRoot: string;
      let relPath: string;
      if (rawRepo) {
        repoRoot = rawRepo;
        relPath = rawPath;
      } else {
        const resolved = await resolveRootForPath(rawPath, opts.userHome, extraRoots);
        if (!resolved || !resolved.relPath) {
          throw new DaemonHttpError(403, 'forbidden_root', '허용된 작업 공간 밖의 파일은 열 수 없어요.');
        }
        repoRoot = resolved.root;
        relPath = resolved.relPath;
      }

      const file = await safeReadRepoFile(repoRoot, relPath, {
        userHome: opts.userHome,
        extraRoots,
        maxBytes: openMaxBytes,
      });

      const now = Date.now();
      for (const [k, v] of opts.openTokens) {
        if (v.expiresAt <= now) opts.openTokens.delete(k);
      }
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

      return {
        url: `files/${token}`,
        name: file.name,
        size: file.size,
        contentType,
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
