/**
 * Bridges `@ax-devstudio/core`'s `DevHub` + `LocalTelemetryStore` to
 * `@ax-devstudio/latte`'s `DevStudioBridge` interface.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  isAllowedRepoPath,
  type DevHub,
  type DevProjectStore,
  type DevSessionSummary as CoreSessionSummary,
} from '@ax-devstudio/core';
import type {
  DevAttentionItem,
  DevHostInfo,
  DevProjectInfo,
  DevPullRequest,
  DevSessionDetail,
  DevSessionStatus,
  DevSessionSummary,
  DevStudioBridge,
  DevSummaryEvent,
  DevUsageSnapshot,
  FileSearchMatch,
  FileSnippet,
  ListPrsOpts,
  ListSessionsOpts,
} from '@ax-devstudio/latte';
import { DaemonHttpError, type LocalTelemetryStore } from './storage.js';

export const DEFAULT_SAFE_FILE_MAX_BYTES = 256 * 1024;
export const FILE_VIEWER_MAX_BYTES = 20 * 1024 * 1024;

function formatMaxFileSize(maxBytes: number): string {
  if (maxBytes >= 1024 * 1024) return `${Math.round(maxBytes / (1024 * 1024))}MB`;
  if (maxBytes >= 1024) return `${Math.round(maxBytes / 1024)}KB`;
  return `${maxBytes}B`;
}

const BLOCKED_BASENAME_PATTERNS = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|key|p8|p12|pfx)$/i,
  /^id_rsa(?:\..*)?$/i,
  /^id_ed25519(?:\..*)?$/i,
  /^\.netrc$/i,
  /^\.npmrc$/i,
  /^credentials\.json$/i,
];

const BLOCKED_DIR_SEGMENTS = new Set(['.aws', '.ssh', '.ax-devstudio', '.claude', '.gnupg']);

function isBlockedSinglePath(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return false;
  const segments = normalized.split('/').filter(Boolean);
  const lowerSegments = segments.map((s) => s.toLowerCase());
  const base = lowerSegments.at(-1) ?? '';

  for (const re of BLOCKED_BASENAME_PATTERNS) {
    if (re.test(base)) return true;
  }
  for (let i = 0; i < lowerSegments.length; i++) {
    const seg = lowerSegments[i]!;
    const next = lowerSegments[i + 1];
    if (BLOCKED_DIR_SEGMENTS.has(seg)) return true;
    if (seg === '.git' && next === 'config') return true;
    if (seg === '.codex' && next === 'auth.json') return true;
    if (seg === '.docker' && next === 'config.json') return true;
    if (seg === '.kube' && next === 'config') return true;
  }
  return false;
}

export function isBlockedSecretPath(relPath: string, realPath?: string): boolean {
  if (isBlockedSinglePath(relPath)) return true;
  if (realPath && isBlockedSinglePath(realPath)) return true;
  return false;
}

export interface SafeReadRepoFileOptions {
  userHome?: string;
  extraRoots?: string[];
  maxBytes?: number;
}

export interface SafeReadRepoFileResult {
  repoRoot: string;
  realRoot: string;
  realTarget: string;
  relPath: string;
  name: string;
  size: number;
  bytes: Buffer;
}

/**
 * Hardened repository file reader:
 * 1. Verifies `repoRoot` is inside an allowed workspace root (`isAllowedRepoPath`).
 * 2. Resolves BOTH `realRoot` and `realTarget` via `fs.realpath` and verifies containment
 *    (`realTarget === realRoot || realTarget.startsWith(realRoot + path.sep)`), blocking all symlink escapes.
 * 3. Blocks sensitive secret files/directories (`.env*`, `*.pem`, `*.key`, `*.p8`, `id_rsa*`, `id_ed25519*`,
 *    `.netrc`, `credentials.json`, `.git/config`, `.aws/`, `.ssh/`).
 * 4. Opens via a `FileHandle`, verifies `(await fh.stat()).isFile()`, and performs a true bounded
 *    `fh.read` loop capped at `maxBytes + 1` bytes so a concurrently growing file can never exceed `maxBytes`.
 */
export async function safeReadRepoFile(
  repoRoot: string,
  relPath: string,
  opts: SafeReadRepoFileOptions = {},
): Promise<SafeReadRepoFileResult> {
  const maxBytes = opts.maxBytes ?? DEFAULT_SAFE_FILE_MAX_BYTES;
  const resolvedRoot = path.resolve(repoRoot);
  if (!isAllowedRepoPath(resolvedRoot, opts.userHome, opts.extraRoots)) {
    throw new DaemonHttpError(403, 'forbidden_root', '허용된 작업 공간 밖의 파일에는 접근할 수 없어요.');
  }

  let realRoot: string;
  try {
    realRoot = await fs.realpath(resolvedRoot);
  } catch {
    throw new DaemonHttpError(404, 'not_found', '작업 경로를 찾지 못했어요.');
  }
  if (!isAllowedRepoPath(realRoot, opts.userHome, opts.extraRoots)) {
    throw new DaemonHttpError(403, 'forbidden_root', '허용된 작업 공간 밖의 파일에는 접근할 수 없어요.');
  }

  const cleanRel = relPath.trim();
  if (!cleanRel || cleanRel.includes('\0')) {
    throw new DaemonHttpError(400, 'invalid_path', '파일 경로가 올바르지 않아요.');
  }
  if (isBlockedSecretPath(cleanRel)) {
    throw new DaemonHttpError(403, 'forbidden_secret', '보안상 민감한 파일은 열 수 없어요.');
  }

  const candidate = path.resolve(realRoot, cleanRel);
  if (candidate !== realRoot && !candidate.startsWith(`${realRoot}${path.sep}`)) {
    throw new DaemonHttpError(403, 'path_escape', '저장소 밖의 파일에는 접근할 수 없어요.');
  }

  let realTarget: string;
  try {
    realTarget = await fs.realpath(candidate);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      throw new DaemonHttpError(404, 'not_found', '파일을 찾지 못했어요.');
    }
    throw new DaemonHttpError(403, 'forbidden', '파일에 접근할 수 없어요.');
  }

  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new DaemonHttpError(403, 'symlink_escape', '심볼릭 링크로 저장소 밖 파일에 접근할 수 없어요.');
  }

  const relFromRealRoot = path.relative(realRoot, realTarget);
  if (isBlockedSecretPath(relFromRealRoot, realTarget)) {
    throw new DaemonHttpError(403, 'forbidden_secret', '보안상 민감한 파일은 열 수 없어요.');
  }

  const fh = await fs.open(realTarget, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new DaemonHttpError(400, 'not_a_file', '일반 파일만 열 수 있어요.');
    }
    if (st.size > maxBytes) {
      throw new DaemonHttpError(413, 'file_too_large', `파일이 너무 커요 (최대 ${formatMaxFileSize(maxBytes)}).`);
    }

    const limit = maxBytes + 1;
    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead < limit) {
      const toRead = Math.min(64 * 1024, limit - totalRead);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new DaemonHttpError(413, 'file_too_large', `파일이 너무 커요 (최대 ${formatMaxFileSize(maxBytes)}).`);
      }
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
    }

    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead);
    return {
      repoRoot: resolvedRoot,
      realRoot,
      realTarget,
      relPath: relFromRealRoot,
      name: path.basename(realTarget),
      size: bytes.length,
      bytes,
    };
  } finally {
    await fh.close();
  }
}

function mapSessionStatus(s: CoreSessionSummary): DevSessionStatus {
  if (s.waiting?.kind === 'permission') return 'waiting_permission';
  if (s.waiting?.kind === 'owner_ask' || s.waiting?.kind === 'proposal') return 'waiting_owner';
  if (s.collab?.status === 'needs_owner') return 'blocked';
  if (s.status === 'running' || s.status === 'reviewing') return 'running';
  if (s.status === 'error') return 'failed';
  return 'idle';
}

function mapSummary(s: CoreSessionSummary): DevSessionSummary {
  const ciStatus: DevSessionSummary['ciStatus'] =
    s.pr?.checks === 'failure'
      ? 'failing'
      : s.pr?.checks === 'pending'
        ? 'pending'
        : s.pr?.checks === 'success'
          ? 'passing'
          : 'none';
  return {
    id: s.id,
    host: s.host,
    project: s.projectId ?? s.repoName,
    repoPath: s.repoPath,
    branch: s.branch,
    title: s.title,
    model: s.model,
    agent: s.source,
    status: mapSessionStatus(s),
    phase: s.collab?.stage,
    summary: s.lastLine || s.collab?.detail,
    prUrl: s.pr?.url ?? s.collab?.prUrl,
    ciStatus,
    updatedAt: s.updatedAt,
    createdAt: s.createdAt,
    unreadAttention: s.waiting?.count ?? (s.waiting ? 1 : 0),
  };
}

export interface HubLatteBridgeOptions {
  hub: DevHub;
  telemetry: LocalTelemetryStore;
  projectStore?: DevProjectStore;
  localHostId?: string;
  userHome?: string;
  extraRoots?: string[];
}

export function createHubLatteBridge(opts: HubLatteBridgeOptions): DevStudioBridge {
  const { hub, telemetry, projectStore, localHostId, userHome, extraRoots } = opts;

  return {
    async listSessions(listOpts?: ListSessionsOpts): Promise<DevSessionSummary[]> {
      const res = await hub.list({
        limit: listOpts?.limit ?? 50,
        host: listOpts?.host,
        q: listOpts?.project,
      });
      let items = res.sessions.map(mapSummary);
      if (listOpts?.status && listOpts.status !== 'all') {
        if (listOpts.status === 'active') {
          items = items.filter(
            (s) =>
              s.status === 'running' ||
              s.status === 'waiting_permission' ||
              s.status === 'waiting_owner' ||
              s.status === 'blocked',
          );
        } else {
          items = items.filter((s) => s.status === listOpts.status);
        }
      }
      return items;
    },

    async getSessionDetail(id: string, detailOpts?: { limit?: number; peek?: boolean }): Promise<DevSessionDetail | null> {
      try {
        const s = await hub.detail(id, { limit: detailOpts?.limit ?? 40, peek: detailOpts?.peek });
        if (!s) return null;
        const base = mapSummary(s);
        return {
          ...base,
          turns: s.turns.map((t) => ({
            id: t.id,
            role: t.role === 'review' ? 'assistant' : t.role,
            text: t.text,
            at: t.at,
            model: t.model,
            collabRole: t.collabRole,
            automated: t.fromReport,
            fromReport: t.fromReport,
          })),
          hasMoreTurns: s.hasMore,
          worktreePath: s.worktree ? s.repoPath : undefined,
          diffStat: s.gitDiffStat,
          lastError: s.status === 'error' ? s.lastLine : undefined,
        };
      } catch {
        return null;
      }
    },

    async runAction(action: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
      const res = await hub.act(action, body);
      return (res && typeof res === 'object' ? res : { ok: true, result: res }) as Record<string, unknown>;
    },

    async getAttention(): Promise<DevAttentionItem[]> {
      const snap = await hub.attention();
      return snap.items.map((item) => {
        const kindMap: Record<string, DevAttentionItem['kind']> = {
          permission: 'permission',
          owner_ask: 'owner_ask',
          merge_approval: 'pr_approval',
          proposal: 'owner_ask',
          collab_blocked: 'blocker',
          usage_limit: 'usage_limit',
          error: 'blocker',
          interrupted: 'blocker',
          bot_work: 'blocker',
          bot_trigger: 'owner_ask',
        };
        return {
          id: item.id,
          kind: kindMap[item.kind] ?? 'blocker',
          sessionId: item.sessionId,
          project: item.repoName,
          title: item.title,
          detail: item.detail,
          urgent: item.urgent,
          prUrl: item.prUrl,
          createdAt: item.at,
        };
      });
    },

    async getPrs(prOpts?: ListPrsOpts): Promise<DevPullRequest[]> {
      const targetSession = prOpts?.sessionId;
      let repo = prOpts?.repo;
      let host: string | undefined;
      if (!targetSession && !repo && prOpts?.project) {
        const projects = projectStore ? await projectStore.read() : (await hub.list({ limit: 1 })).projects ?? [];
        const found = projects.find(
          (p) => p.id === prOpts.project || p.name.toLowerCase() === prOpts.project!.toLowerCase(),
        );
        if (found) {
          repo = found.primaryRepo;
          host = found.host;
        }
      }
      if (!targetSession && !repo) return [];
      try {
        const prs = await hub.prs(targetSession ? { sessionId: targetSession } : { host, repo });
        return prs
          .filter((pr) => !prOpts?.state || prOpts.state === 'ALL' || pr.state.toUpperCase() === prOpts.state)
          .map((pr) => ({
            number: pr.number,
            title: pr.title,
            url: pr.url,
            repo: repo ?? targetSession ?? 'repo',
            project: prOpts?.project,
            branch: pr.headRefName,
            baseBranch: pr.baseRefName,
            state: pr.state,
            draft: pr.isDraft,
            ciStatus: pr.checks.state === 'failure'
              ? 'failing'
              : pr.checks.state === 'pending'
                ? 'pending'
                : pr.checks.state === 'success'
                  ? 'passing'
                  : 'unknown',
            reviewDecision: (pr.reviewDecision as DevPullRequest['reviewDecision']) ?? 'NONE',
            sessionId: targetSession,
            updatedAt: pr.updatedAt,
          }));
      } catch {
        return [];
      }
    },

    async getUsage(period: '5h' | '7d' | 'today' | 'all' = 'today'): Promise<DevUsageSnapshot> {
      const now = new Date();
      const since =
        period === '5h'
          ? new Date(now.getTime() - 5 * 3600_000)
          : period === '7d'
            ? new Date(now.getTime() - 7 * 86_400_000)
            : period === 'today'
              ? new Date(now.getTime() - 86_400_000)
              : new Date(0);
      const batch = await hub.usage({ since, until: now }).catch(() => ({ events: [], hosts: [] }));
      let totalTokens = 0;
      let totalCostUsd = 0;
      for (const ev of batch.events) {
        totalTokens += ev.inputTokens + ev.outputTokens;
        totalCostUsd += ev.costUsd;
      }
      const snapshots = telemetry.latestSnapshots();
      const byProvider = new Map<string, DevUsageSnapshot['providers'][number]>();
      for (const s of snapshots) {
        const entry = byProvider.get(s.account) ?? { provider: s.account };
        if (s.window === 'five_hour') {
          entry.fiveHourPct = Math.round(s.utilization * 100);
          entry.fiveHourResetsAt = s.resetsAt ?? undefined;
        } else {
          entry.sevenDayPct = Math.round(s.utilization * 100);
          entry.sevenDayResetsAt = s.resetsAt ?? undefined;
        }
        byProvider.set(s.account, entry);
      }
      const providers = [...byProvider.values()];
      return {
        period,
        capturedAt: now.toISOString(),
        providers,
        totalTodayTokens: totalTokens,
        totalTodayCostUsd: totalCostUsd,
        warnings: providers
          .filter((p) => (p.fiveHourPct ?? 0) >= 85 || (p.sevenDayPct ?? 0) >= 85)
          .map((p) => `${p.provider} quota usage above 85%`),
      };
    },

    async listProjects(): Promise<DevProjectInfo[]> {
      const projects = projectStore ? await projectStore.read() : (await hub.list({ limit: 1 })).projects ?? [];
      return projects.map((p) => ({
        id: p.id,
        name: p.name,
        repoPath: p.primaryRepo,
        host: p.host,
        roleModels: p.roles ? Object.fromEntries(Object.entries(p.roles).filter((kv): kv is [string, string] => typeof kv[1] === 'string')) : undefined,
        testCommand: p.testCommand,
        rules: p.notes ? [p.notes] : undefined,
      }));
    },

    async listHosts(): Promise<DevHostInfo[]> {
      const list = await hub.list({ limit: 1 });
      return list.hosts.map((h) => ({
        id: h.id,
        name: h.label,
        online: h.online,
        local: localHostId ? h.id === localHostId : undefined,
      }));
    },

    subscribeSummaries(cb: (event: DevSummaryEvent) => void): () => void {
      return hub.subscribeSummaries((raw) => {
        const summary = mapSummary(raw);
        const type: DevSummaryEvent['type'] =
          summary.status === 'failed'
            ? 'session_failed'
            : summary.status === 'waiting_permission' || summary.status === 'waiting_owner'
              ? 'attention_added'
              : 'session_updated';
        cb({
          type,
          sessionId: summary.id,
          project: summary.project,
          summary,
          urgent: summary.status === 'waiting_permission' || summary.status === 'waiting_owner',
          at: new Date().toISOString(),
        });
      });
    },

    async searchFiles(repoPath: string, q: string): Promise<FileSearchMatch[]> {
      const resolved = path.resolve(repoPath);
      if (!isAllowedRepoPath(resolved, userHome, extraRoots)) return [];
      const needle = q.trim().toLowerCase();
      if (!needle) return [];
      const matches: FileSearchMatch[] = [];
      const walk = async (dir: string, depth: number): Promise<void> => {
        if (depth > 6 || matches.length >= 40) return;
        let entries;
        try {
          entries = await fs.readdir(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const entry of entries) {
          if (matches.length >= 40) break;
          if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.ax-worktrees') {
            continue;
          }
          const full = path.join(dir, entry.name);
          const rel = path.relative(resolved, full);
          if (isBlockedSecretPath(rel, full)) continue;
          if (entry.isDirectory()) {
            await walk(full, depth + 1);
          } else if (entry.isFile() && rel.toLowerCase().includes(needle)) {
            matches.push({ relPath: rel });
          }
        }
      };
      await walk(resolved, 0);
      return matches;
    },

    async readFileSnippet(
      repoPath: string,
      relPath: string,
      startLine = 1,
      endLine = 120,
    ): Promise<FileSnippet | null> {
      try {
        const res = await safeReadRepoFile(repoPath, relPath, {
          userHome,
          extraRoots,
          maxBytes: DEFAULT_SAFE_FILE_MAX_BYTES,
        });
        const raw = res.bytes.toString('utf8');
        const lines = raw.split(/\r?\n/);
        const s = Math.max(1, startLine);
        const e = Math.min(lines.length, Math.max(s, endLine));
        return {
          repoPath: res.repoRoot,
          relPath: res.relPath,
          startLine: s,
          endLine: e,
          totalLines: lines.length,
          content: lines.slice(s - 1, e).join('\n'),
        };
      } catch {
        return null;
      }
    },
  };
}
