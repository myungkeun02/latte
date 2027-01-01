/**
 * Bridges `@ax-devstudio/core`'s `DevHub` + `LocalTelemetryStore` to
 * `@ax-devstudio/latte`'s `DevStudioBridge` interface.
 */
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  COLLAB_CARD_RE,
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

const formatMaxFileSize = (maxBytes: number): string =>
  maxBytes >= 1024 * 1024 ? `${Math.round(maxBytes / (1024 * 1024))}MB`
  : maxBytes >= 1024 ? `${Math.round(maxBytes / 1024)}KB`
  : `${maxBytes}B`;

const BLOCKED_BASENAME_RE = /^(?:\.env(?:\..+)?|id_rsa(?:\..*)?|id_ed25519(?:\..*)?|\.netrc|\.npmrc|credentials\.json)$|\.(?:pem|key|p8|p12|pfx)$/i;
const STUDIO_SECRET_BASENAMES = new Set(['devices.json', 'relay.json', 'local.token']);
const BLOCKED_DIR_SEGMENTS = new Set(['.aws', '.ssh', '.ax-devstudio', '.claude', '.gnupg']);
const BLOCKED_PAIR_SEGMENTS = new Set(['.git/config', '.codex/auth.json', '.docker/config.json', '.kube/config']);
const SKIP_WALK_DIRS = new Set(['.git', 'node_modules', 'dist', '.ax-worktrees']);

function isBlockedSinglePath(candidate: string): boolean {
  const segs = candidate.replace(/\\/g, '/').replace(/^\/+/, '').split('/').filter(Boolean).map((s) => s.toLowerCase());
  if (!segs.length) return false;
  if (BLOCKED_BASENAME_RE.test(segs.at(-1)!)) return true;
  return segs.some((seg, i) => BLOCKED_DIR_SEGMENTS.has(seg) || (i + 1 < segs.length && BLOCKED_PAIR_SEGMENTS.has(`${seg}/${segs[i + 1]}`)));
}

export function isBlockedSecretPath(relPath: string, realPath?: string): boolean {
  return isBlockedSinglePath(relPath) || Boolean(realPath && isBlockedSinglePath(realPath));
}

export interface SafeReadRepoFileOptions {
  userHome?: string;
  extraRoots?: string[];
  /**
   * Explicitly whitelisted root directories (such as `<studioHome>/dev-studio/generated` and
   * `<studioHome>/dev-studio/screenshots`) whose own prefix may contain a blocked directory
   * segment like `.ax-devstudio`. Secret-path checks still run on all path segments inside
   * the whitelisted root, and containment/symlink protections remain enforced.
   */
  allowSecretPrefixRoots?: string[];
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

const isContainedIn = (target: string, root: string): boolean => target === root || target.startsWith(`${root}${path.sep}`);

async function matchAllowSecretPrefixRoot(
  realRoot: string,
  realTarget: string,
  allowSecretPrefixRoots?: string[],
): Promise<string | null> {
  if (!allowSecretPrefixRoots?.length) return null;
  for (const rawRoot of allowSecretPrefixRoots) {
    if (!rawRoot) continue;
    const resolvedAllowed = path.resolve(rawRoot);
    const lst = await fs.lstat(resolvedAllowed).catch(() => null);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) continue;
    const realAllowed = await fs.realpath(resolvedAllowed).catch(() => null);
    if (realAllowed && isContainedIn(realRoot, realAllowed) && isContainedIn(realTarget, realAllowed)) {
      return realAllowed;
    }
  }
  return null;
}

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
  const realRoot = await fs.realpath(resolvedRoot).catch(() => {
    throw new DaemonHttpError(404, 'not_found', '작업 경로를 찾지 못했어요.');
  });
  if (!isAllowedRepoPath(realRoot, opts.userHome, opts.extraRoots)) {
    throw new DaemonHttpError(403, 'forbidden_root', '허용된 작업 공간 밖의 파일에는 접근할 수 없어요.');
  }

  const cleanRel = relPath.trim();
  if (!cleanRel || cleanRel.includes('\0')) throw new DaemonHttpError(400, 'invalid_path', '파일 경로가 올바르지 않아요.');
  if (isBlockedSecretPath(cleanRel)) throw new DaemonHttpError(403, 'forbidden_secret', '보안상 민감한 파일은 열 수 없어요.');

  const candidate = path.resolve(realRoot, cleanRel);
  if (!isContainedIn(candidate, realRoot)) throw new DaemonHttpError(403, 'path_escape', '저장소 밖의 파일에는 접근할 수 없어요.');

  const realTarget = await fs.realpath(candidate).catch((err) => {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new DaemonHttpError(404, 'not_found', '파일을 찾지 못했어요.');
    throw new DaemonHttpError(403, 'forbidden', '파일에 접근할 수 없어요.');
  });
  if (!isContainedIn(realTarget, realRoot)) {
    throw new DaemonHttpError(403, 'symlink_escape', '심볼릭 링크로 저장소 밖 파일에 접근할 수 없어요.');
  }

  const relFromRealRoot = path.relative(realRoot, realTarget);
  const matchedPrefixRoot = await matchAllowSecretPrefixRoot(realRoot, realTarget, opts.allowSecretPrefixRoots);
  if (matchedPrefixRoot) {
    const relFromPrefixRoot = path.relative(matchedPrefixRoot, realTarget);
    const baseName = path.basename(realTarget).toLowerCase();
    if (STUDIO_SECRET_BASENAMES.has(baseName) || isBlockedSecretPath(relFromRealRoot) || isBlockedSecretPath(relFromPrefixRoot)) {
      throw new DaemonHttpError(403, 'forbidden_secret', '보안상 민감한 파일은 열 수 없어요.');
    }
  } else if (isBlockedSecretPath(relFromRealRoot, realTarget)) {
    throw new DaemonHttpError(403, 'forbidden_secret', '보안상 민감한 파일은 열 수 없어요.');
  }

  const fh = await fs.open(realTarget, 'r');
  try {
    const st = await fh.stat();
    if (!st.isFile()) throw new DaemonHttpError(400, 'not_a_file', '일반 파일만 열 수 있어요.');
    const tooLarge = () => new DaemonHttpError(413, 'file_too_large', `파일이 너무 커요 (최대 ${formatMaxFileSize(maxBytes)}).`);
    if (st.size > maxBytes) throw tooLarge();

    const chunks: Buffer[] = [];
    let totalRead = 0;
    while (totalRead <= maxBytes) {
      const toRead = Math.min(64 * 1024, maxBytes + 1 - totalRead);
      const chunk = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(chunk, 0, toRead, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) throw tooLarge();
      chunks.push(bytesRead === toRead ? chunk : chunk.subarray(0, bytesRead));
    }
    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead);
    return { repoRoot: resolvedRoot, realRoot, realTarget, relPath: relFromRealRoot, name: path.basename(realTarget), size: bytes.length, bytes };
  } finally {
    await fh.close();
  }
}

const CI_MAP = { failure: 'failing', pending: 'pending', success: 'passing' } as const;
const ACTIVE_STATUSES = new Set<DevSessionStatus>(['running', 'waiting_permission', 'waiting_owner', 'blocked']);
const ATTENTION_KIND_MAP: Record<string, DevAttentionItem['kind']> = {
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
const PERIOD_WINDOW_MS: Record<'5h' | '7d' | 'today', number> = {
  '5h': 5 * 3600_000,
  '7d': 7 * 86_400_000,
  today: 86_400_000,
};

function mapSessionStatus(s: CoreSessionSummary): DevSessionStatus {
  if (s.waiting?.kind === 'permission') return 'waiting_permission';
  if (s.waiting?.kind === 'owner_ask' || s.waiting?.kind === 'proposal') return 'waiting_owner';
  if (s.collab?.status === 'needs_owner') return s.collab.stage === 'approval' ? 'waiting_owner' : 'blocked';
  if (s.status === 'running' || s.status === 'reviewing') return 'running';
  return s.status === 'error' ? 'failed' : 'idle';
}

function mapSummary(s: CoreSessionSummary): DevSessionSummary {
  const checks = s.pr?.checks;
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
    prUrl: s.collab?.stage === 'approval' ? s.collab.prUrl : s.pr?.url ?? s.collab?.prUrl,
    ciStatus: checks && checks in CI_MAP ? CI_MAP[checks as keyof typeof CI_MAP] : 'none',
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

const collabInput = z.object({
  sessionId: z.string().trim().min(1),
  mode: z.enum(['discuss', 'ship']),
  members: z.array(z.string().trim().min(1).max(120)).min(2).max(4),
  task: z.string().trim().optional(),
  steers: z.array(z.string()).default([]),
});

async function handleAttention(hub: DevHub, action: 'attention.resolve' | 'attention.snooze', body: Record<string, unknown>) {
  const { items, snoozed } = await hub.attention();
  const item = [...items, ...snoozed].find(i => i.id === body.attentionId);
  if (!item || (body.sessionId !== undefined && body.sessionId !== item.sessionId)) {
    throw new DaemonHttpError(409, 'stale_attention', 'Attention item is missing or belongs to another session.');
  }
  const target = { id: item.id, sessionId: item.sessionId, itemAt: item.at };
  if (action === 'attention.snooze') {
    const minutes = z.number().int().min(5).max(1440).parse(body.minutes);
    return hub.act('attention', { ...target, op: 'snooze', minutes });
  }
  if (item.kind === 'permission') {
    if (!item.refId || (body.decision !== 'approve' && body.decision !== 'deny')) {
      throw new DaemonHttpError(400, 'invalid_decision', 'Permission requests require an explicit approve or deny decision.');
    }
    return hub.act('permission', {
      sessionId: item.sessionId, permissionId: item.refId, decision: body.decision === 'approve' ? 'allow' : 'deny',
    });
  }
  if (body.decision !== undefined || ['merge_approval', 'owner_ask', 'proposal', 'bot_trigger'].includes(item.kind)) {
    throw new DaemonHttpError(400, 'invalid_decision', 'Use the matching approval or answer action for this item.');
  }
  return hub.act('attention', { ...target, op: 'resolve' });
}

const pendingApproval = z.object({
  sessionId: z.string(), prUrl: z.string(), prNumber: z.number(), token: z.string().regex(/^[0-9a-f]{24}$/),
});

async function decidePr(hub: DevHub, decision: 'merge' | 'hold', body: Record<string, unknown>) {
  const { sessionId, prUrl } = body;
  const invalid = () => new DaemonHttpError(409, 'invalid_pr_approval', 'No matching pending PR approval for this session.');
  if (typeof sessionId !== 'string' || !sessionId.trim() || typeof prUrl !== 'string') throw invalid();
  const number = /^https:\/\/[\w.-]+\/[\w.-]+\/[\w.-]+\/pull\/([1-9]\d*)$/.exec(prUrl)?.[1];
  if (!number) throw invalid();

  const { host, id, backend } = hub.route(sessionId);
  const session = await hub.detail(sessionId, { peek: true, limit: 1 });
  const collab = session?.collab;
  if (session?.id !== hub.toGlobal(host, id) || collab?.kind !== 'ship' || collab.status !== 'needs_owner'
    || collab.stage !== 'approval' || collab.prUrl !== prUrl || collab.prNumber !== Number(number)) throw invalid();

  // Only trust Core's session-bound card or its unposted approval queue. A Latte card ID is unrelated.
  let token: string | undefined;
  if (collab.cardId) {
    const card = COLLAB_CARD_RE.exec(`${collab.cardId}:${decision}`);
    if (card?.[1] !== host) throw invalid();
    token = card[2];
  } else {
    const { pending } = await backend.act('collabPending', {});
    if (!Array.isArray(pending)) throw invalid();
    const matches = pending.map(entry => pendingApproval.safeParse(entry).data)
      .filter(p => p?.sessionId === id && p.prUrl === prUrl && p.prNumber === collab.prNumber);
    if (matches.length !== 1) throw invalid();
    token = matches[0]?.token;
  }
  if (!token) throw invalid();
  // Core claims the approval once, checks expiry, and pins merge to the reviewed head.
  const result = await hub.decideCollabApproval(host, token, decision);
  if (!result.ok) throw new DaemonHttpError(409, 'pr_decision_failed', result.text);
  return { ...result };
}

export function createHubLatteBridge(opts: HubLatteBridgeOptions): DevStudioBridge {
  const { hub, telemetry, projectStore, localHostId, userHome, extraRoots } = opts;
  const readProjects = () => (projectStore ? projectStore.read() : hub.list({ limit: 1 }).then((r) => r.projects ?? []));

  return {
    async listSessions(listOpts?: ListSessionsOpts): Promise<DevSessionSummary[]> {
      const res = await hub.list({ limit: listOpts?.limit ?? 50, host: listOpts?.host, q: listOpts?.project });
      const items = res.sessions.map(mapSummary);
      if (!listOpts?.status || listOpts.status === 'all') return items;
      return listOpts.status === 'active'
        ? items.filter((s) => ACTIVE_STATUSES.has(s.status))
        : items.filter((s) => s.status === listOpts.status);
    },

    async getSessionDetail(id: string, detailOpts?: { limit?: number; peek?: boolean }): Promise<DevSessionDetail | null> {
      try {
        const s = await hub.detail(id, { limit: detailOpts?.limit ?? 40, peek: detailOpts?.peek });
        if (!s) return null;
        return {
          ...mapSummary(s),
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
      switch (action) {
        case 'create':
        case 'stop':
          return hub.act(action, body);
        case 'steer':
          return hub.act('send', { sessionId: body.sessionId, prompt: body.text });
        case 'collab': {
          const { sessionId, mode, members, task, steers } = collabInput.parse(body);
          const instruction = mode === 'discuss' ? 'Review the proposed plan.' : 'Implement and verify the plan.';
          const prompt = [instruction, task, ...steers].filter(Boolean).join('\n');
          return hub.act('send', { sessionId, prompt, collab: { kind: mode, members } });
        }
        case 'attention.resolve':
        case 'attention.snooze':
          return handleAttention(hub, action, body);
        case 'pr.merge':
        case 'pr.hold':
          return decidePr(hub, action === 'pr.merge' ? 'merge' : 'hold', body);
        default:
          throw new DaemonHttpError(404, 'unknown_action', 'Unsupported Latte action.');
      }
    },

    async getAttention(): Promise<DevAttentionItem[]> {
      const { items } = await hub.attention();
      return items.map((item) => ({
        id: item.id,
        kind: ATTENTION_KIND_MAP[item.kind] ?? 'blocker',
        sessionId: item.sessionId,
        project: item.repoName,
        title: item.title,
        detail: item.detail,
        urgent: item.urgent,
        prUrl: item.prUrl,
        createdAt: item.at,
      }));
    },

    async getPrs(prOpts?: ListPrsOpts): Promise<DevPullRequest[]> {
      const targetSession = prOpts?.sessionId;
      let repo = prOpts?.repo;
      let host: string | undefined;
      if (!targetSession && !repo && prOpts?.project) {
        const found = (await readProjects()).find(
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
            ciStatus: pr.checks.state in CI_MAP ? CI_MAP[pr.checks.state as keyof typeof CI_MAP] : 'unknown',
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
      const since = period === 'all' ? new Date(0) : new Date(now.getTime() - PERIOD_WINDOW_MS[period]);
      const batch = await hub.usage({ since, until: now }).catch(() => ({ events: [], hosts: [] }));
      let totalTokens = 0;
      let totalCostUsd = 0;
      for (const ev of batch.events) {
        totalTokens += ev.inputTokens + ev.outputTokens;
        totalCostUsd += ev.costUsd;
      }
      const byProvider = new Map<string, DevUsageSnapshot['providers'][number]>();
      for (const s of telemetry.latestSnapshots()) {
        const entry = byProvider.get(s.account) ?? { provider: s.account };
        const pct = Math.round(s.utilization * 100);
        if (s.window === 'five_hour') {
          entry.fiveHourPct = pct;
          entry.fiveHourResetsAt = s.resetsAt ?? undefined;
        } else {
          entry.sevenDayPct = pct;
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
        warnings: providers.filter((p) => (p.fiveHourPct ?? 0) >= 85 || (p.sevenDayPct ?? 0) >= 85).map((p) => `${p.provider} quota usage above 85%`),
      };
    },

    async listProjects(): Promise<DevProjectInfo[]> {
      return (await readProjects()).map((p) => ({
        id: p.id,
        name: p.name,
        repoPath: p.primaryRepo,
        host: p.host,
        roles: structuredClone(p.roles),
        worktree: p.worktree,
        roleModels: { coordinator: p.roles.coordinator, lead: p.roles.coordinator, ...(p.roles.review[0] ? { review: p.roles.review[0] } : {}) },
        testCommand: p.testCommand,
        rules: p.notes ? [p.notes] : undefined,
      }));
    },

    async listHosts(): Promise<DevHostInfo[]> {
      const { hosts } = await hub.list({ limit: 1 });
      return hosts.map((h) => ({ id: h.id, name: h.label, online: h.online, local: localHostId ? h.id === localHostId : undefined }));
    },

    subscribeSummaries(cb: (event: DevSummaryEvent) => void): () => void {
      return hub.subscribeSummaries((raw) => {
        const summary = mapSummary(raw);
        const urgent = summary.status === 'waiting_permission' || summary.status === 'waiting_owner';
        cb({
          type: summary.status === 'failed' ? 'session_failed' : urgent ? 'attention_added' : 'session_updated',
          sessionId: summary.id,
          project: summary.project,
          summary,
          urgent,
          at: new Date().toISOString(),
        });
      });
    },

    async searchFiles(repoPath: string, q: string): Promise<FileSearchMatch[]> {
      const resolved = path.resolve(repoPath);
      const needle = q.trim().toLowerCase();
      if (!needle || !isAllowedRepoPath(resolved, userHome, extraRoots)) return [];
      const matches: FileSearchMatch[] = [];
      const walk = async (dir: string, depth: number): Promise<void> => {
        if (depth > 6 || matches.length >= 40) return;
        const entries = await fs.readdir(dir, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) {
          if (matches.length >= 40) break;
          if (SKIP_WALK_DIRS.has(entry.name)) continue;
          const full = path.join(dir, entry.name);
          const rel = path.relative(resolved, full);
          if (isBlockedSecretPath(rel, full)) continue;
          if (entry.isDirectory()) await walk(full, depth + 1);
          else if (entry.isFile() && rel.toLowerCase().includes(needle)) matches.push({ relPath: rel });
        }
      };
      await walk(resolved, 0);
      return matches;
    },

    async readFileSnippet(repoPath: string, relPath: string, startLine = 1, endLine = 120): Promise<FileSnippet | null> {
      try {
        const res = await safeReadRepoFile(repoPath, relPath, { userHome, extraRoots, maxBytes: DEFAULT_SAFE_FILE_MAX_BYTES });
        const lines = res.bytes.toString('utf8').split(/\r?\n/);
        const s = Math.max(1, startLine);
        const e = Math.min(lines.length, Math.max(s, endLine));
        return { repoPath: res.repoRoot, relPath: res.relPath, startLine: s, endLine: e, totalLines: lines.length, content: lines.slice(s - 1, e).join('\n') };
      } catch {
        return null;
      }
    },
  };
}
