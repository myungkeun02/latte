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
import type { LocalTelemetryStore } from './storage.js';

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
          if (entry.isDirectory()) {
            await walk(full, depth + 1);
          } else if (rel.toLowerCase().includes(needle)) {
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
      const root = path.resolve(repoPath);
      if (!isAllowedRepoPath(root, userHome, extraRoots)) return null;
      const target = path.resolve(root, relPath);
      if (!target.startsWith(`${root}${path.sep}`)) return null;
      try {
        const raw = await fs.readFile(target, 'utf8');
        const lines = raw.split(/\r?\n/);
        const s = Math.max(1, startLine);
        const e = Math.min(lines.length, Math.max(s, endLine));
        return {
          repoPath: root,
          relPath: path.relative(root, target),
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
