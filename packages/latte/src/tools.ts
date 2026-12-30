/**
 * Dev Control-Tower Tool Set for Dev Latte:
 * dev.{start,status,stop,steer,sessions,attention,attention.resolve,attention.snooze,prs,projects,usage},
 * files.{search,read} (confined to registered workspace repos with realpath & secret guards),
 * memory.{remember,forget}, and ask.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { buildSessionHandoffSnapshot } from '@ax-devstudio/core';
import { z } from 'zod';
import type { DevProjectInfo, DevStudioBridge } from './bridge.js';
import type { DevWorkTracker } from './dev-work.js';
import { redactSecrets } from './redact.js';
import type { LatteStore } from './store.js';
import { ACTIVE_WORK_PHASES, type CardEvent, type CardOption, type Choice, type DecisionCardKind, type Effect } from './types.js';

export interface SessionSearchLike {
  search(query: string, opts?: { project?: string; sessionId?: string; limit?: number }): {
    strategy?: string;
    literal?: boolean;
    hits: Array<{
      sessionId: string;
      project?: string;
      title?: string;
      branch?: string;
      turnIndex?: number;
      role?: string;
      snippet: string;
      score?: number;
      timestamp?: string;
    }>;
  };
}

export interface ToolExecutionContext {
  bridge: DevStudioBridge;
  store: LatteStore;
  works: DevWorkTracker;
  now: () => Date;
  emittedCards: CardEvent[];
  emittedChoices: Choice[];
  sessionSearch?: SessionSearchLike;
  handoffOutDir?: string;
}

export interface ToolResult { tool: string; ok: boolean; data?: unknown; error?: string }

export interface ToolSpec {
  name: string;
  readOnly: boolean;
  description: string;
  schema: z.ZodTypeAny;
  run: (args: Record<string, unknown>, ctx: ToolExecutionContext) => Promise<ToolResult>;
}

const SECRET_BASENAME_RE = [
  /^\.env(?:\..+)?$/i, /\.(?:pem|p8|key|p12|pfx)$/i, /^id_rsa(?:\..*)?$/i,
  /^id_ed25519(?:\..*)?$/i, /^\.netrc$/i, /^\.npmrc$/i, /^credentials\.json$/i,
];
const SECRET_DIR_SEGMENTS = new Set(['.aws', '.ssh', '.gnupg', '.ax-devstudio', '.claude']);
const SECRET_SEGMENT_PAIRS: readonly [string, string][] = [
  ['.git', 'config'], ['.codex', 'auth.json'], ['.docker', 'config.json'], ['.kube', 'config'],
];
const ASK_DUPLICATE_WINDOW_MS = 60 * 60_000;

export function isBlockedSecretFilePath(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return false;
  const segs = normalized.split('/').filter(Boolean).map((s) => s.toLowerCase());
  const base = segs.at(-1) ?? '';
  return SECRET_BASENAME_RE.some((re) => re.test(base)) ||
    segs.some((seg, i) => SECRET_DIR_SEGMENTS.has(seg) || SECRET_SEGMENT_PAIRS.some(([a, b]) => seg === a && segs[i + 1] === b));
}

export function assertSafeRepoRelPath(repoRoot: string, relPath: string): string {
  const trimmed = relPath.trim();
  if (!trimmed || trimmed.includes('\0') || path.isAbsolute(trimmed)) {
    throw new Error(`Invalid relative file path "${relPath}": must be relative to the project repo.`);
  }
  const root = path.resolve(repoRoot);
  const target = path.resolve(root, trimmed);
  if (target !== root && !target.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Path traversal blocked: "${relPath}" escapes repository root.`);
  }
  const rel = path.relative(root, target);
  if (isBlockedSecretFilePath(rel)) throw new Error(`Blocked sensitive file path: "${relPath}".`);
  return rel;
}

async function assertRealpathContained(repoRoot: string, safeRel: string): Promise<string | null> {
  let realRoot: string;
  let realTarget: string;
  try {
    realRoot = await fs.realpath(path.resolve(repoRoot));
    realTarget = await fs.realpath(path.resolve(realRoot, safeRel));
  } catch {
    return null;
  }
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Symlink escape blocked: "${safeRel}" resolves outside repository root.`);
  }
  const rel = path.relative(realRoot, realTarget);
  if (isBlockedSecretFilePath(rel) || isBlockedSecretFilePath(realTarget)) throw new Error(`Blocked sensitive file path: "${safeRel}".`);
  return rel;
}

async function requireRegisteredRepo(ctx: ToolExecutionContext, projectQuery: string): Promise<DevProjectInfo> {
  const projects = await ctx.bridge.listProjects();
  const norm = projectQuery.trim().toLowerCase();
  const resolved = path.resolve(projectQuery).toLowerCase();
  const found =
    projects.find((p) => p.id.toLowerCase() === norm) ??
    projects.find((p) => p.name.toLowerCase() === norm) ??
    projects.find((p) => path.resolve(p.repoPath).toLowerCase() === resolved);
  if (!found) throw new Error(`Project "${projectQuery}" is not a registered workspace repo.`);
  return found;
}

const s1 = () => z.string().min(1);
const sOpt = () => z.string().optional();

function defineTool<S extends z.ZodTypeAny>(
  name: string,
  readOnly: boolean,
  description: string,
  schema: S,
  handler: (args: z.infer<S>, ctx: ToolExecutionContext, raw: Record<string, unknown>) => Promise<unknown>,
): ToolSpec {
  return {
    name,
    readOnly,
    description,
    schema,
    async run(raw, ctx) {
      return { tool: name, ok: true, data: await handler(schema.parse(raw), ctx, raw) };
    },
  };
}

export const DEV_TOOLS: readonly ToolSpec[] = [
  defineTool(
    'dev.start', false,
    'Start a tracked DevStudio session or multi-phase cross-family build/ship workflow with project grounding and memory preferences.',
    z.object({ project: s1(), task: s1(), title: sOpt(), mode: z.enum(['session', 'build', 'ship']).optional(), members: z.array(s1()).max(4).optional(), discuss: z.boolean().optional() }),
    (a, ctx) => ctx.works.startWork(a),
  ),
  defineTool(
    'dev.status', true,
    'Get current control-tower overview: running/waiting dev works, active sessions, recently finished/blocked items, open attention count, and hosts.',
    z.object({ project: sOpt() }),
    async (a, ctx) => {
      const [sessions, attention, hosts] = await Promise.all([
        ctx.bridge.listSessions({ project: a.project, status: 'all', limit: 30 }),
        ctx.bridge.getAttention(),
        ctx.bridge.listHosts(),
      ]);
      const allWorks = ctx.works.listWorks({ project: a.project, limit: 30 });
      return {
        activeWorks: allWorks.filter((w) => ACTIVE_WORK_PHASES.has(w.phase) || w.phase === 'needs_owner'),
        recentFinished: allWorks.filter((w) => w.phase === 'done' || w.phase === 'failed' || w.phase === 'stopped').slice(0, 5),
        activeSessions: sessions.filter((s) => ['running', 'waiting_permission', 'waiting_owner', 'blocked'].includes(s.status)),
        totalSessions: sessions.length,
        openAttentionCount: attention.length,
        openAttention: attention.slice(0, 10),
        hosts,
      };
    },
  ),
  defineTool(
    'dev.stop', false,
    'Stop a running DevStudio session or tracked dev work by workId or sessionId.',
    z.object({ target: s1().describe('Work ID or session ID to stop'), reason: sOpt() }),
    async (a, ctx) => ({ target: a.target, stopped: true, work: await ctx.works.stopWork(a.target, a.reason) }),
  ),
  defineTool(
    'dev.steer', false,
    'Inject follow-up instructions into a running DevStudio session or tracked dev work.',
    z.object({ target: s1().describe('Work ID or session ID to steer'), instruction: s1() }),
    async (a, ctx) => ({ target: a.target, steered: true, work: await ctx.works.steerWork(a.target, a.instruction) }),
  ),
  defineTool(
    'dev.sessions', true,
    'List/filter DevStudio sessions, OR pass `sessionId` to inspect recent turns, diff summary, and last error of a specific session.',
    z.object({
      sessionId: sOpt(), project: sOpt(), host: sOpt(),
      status: z.enum(['active', 'all', 'idle', 'running', 'waiting_permission', 'waiting_owner', 'blocked', 'done', 'failed', 'stopped', 'archived']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    async (a, ctx) => {
      if (a.sessionId) {
        const detail = await ctx.bridge.getSessionDetail(a.sessionId, { limit: a.limit ?? 20, peek: true });
        if (!detail) throw new Error(`Session "${a.sessionId}" not found.`);
        return { ...detail, turns: detail.turns.map((t) => ({ ...t, text: redactSecrets(t.text) })) };
      }
      return { sessions: await ctx.bridge.listSessions({ project: a.project, host: a.host, status: a.status ?? 'active', limit: a.limit ?? 25 }) };
    },
  ),
  defineTool(
    'dev.search_sessions', true,
    'Search across past and active DevStudio sessions (FTS5 ranked index when available, with safe fallback over session summaries).',
    z.object({
      query: s1().max(300),
      project: sOpt(),
      sessionId: sOpt(),
      limit: z.number().int().min(1).max(30).optional(),
    }),
    async (a, ctx) => {
      const limit = a.limit ?? 10;
      if (ctx.sessionSearch) {
        const res = ctx.sessionSearch.search(a.query, { project: a.project, sessionId: a.sessionId, limit });
        return {
          source: 'fts5',
          query: a.query,
          ...(res.strategy ? { strategy: res.strategy } : {}),
          hits: res.hits.map((h) => ({ ...h, snippet: redactSecrets(h.snippet) })),
        };
      }
      const sessions = await ctx.bridge.listSessions({ project: a.project, status: 'all', limit: 100 });
      const terms = a.query.toLowerCase().split(/\s+/).filter(Boolean);
      const hits = sessions
        .filter((s) => !a.sessionId || s.id === a.sessionId)
        .map((s) => {
          const hay = `${s.id} ${s.title ?? ''} ${s.summary ?? ''} ${s.branch ?? ''} ${s.project ?? ''}`.toLowerCase();
          const matched = terms.filter((t) => hay.includes(t)).length;
          return { s, matched };
        })
        .filter((x) => x.matched > 0)
        .sort((x, y) => y.matched - x.matched || y.s.updatedAt.localeCompare(x.s.updatedAt))
        .slice(0, limit)
        .map(({ s, matched }) => ({
          sessionId: s.id,
          ...(s.project ? { project: s.project } : {}),
          ...(s.title ? { title: s.title } : {}),
          ...(s.branch ? { branch: s.branch } : {}),
          snippet: redactSecrets(s.summary || s.title || s.id),
          score: -matched,
          timestamp: s.updatedAt,
        }));
      return { source: 'bridge_fallback', query: a.query, hits };
    },
  ),
  defineTool(
    'dev.handoff', false,
    'Export a single DevStudio session into an isolated temp markdown snapshot and return a focused or full handoff prompt.',
    z.object({
      sessionId: s1(),
      mode: z.enum(['focused', 'full']).optional().default('focused'),
      focusTopic: sOpt(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    async (a, ctx) => {
      const detail = await ctx.bridge.getSessionDetail(a.sessionId, { limit: a.limit ?? (a.mode === 'full' ? 200 : 40), peek: true });
      if (!detail) throw new Error(`Session "${a.sessionId}" not found.`);
      const snap = buildSessionHandoffSnapshot({
        sessionId: detail.id,
        title: detail.title,
        project: detail.project,
        branch: detail.branch,
        turns: detail.turns.map((t) => ({ role: t.role, text: redactSecrets(t.text), at: t.at })),
        mode: a.mode,
        focusTopic: a.focusTopic,
        outDir: ctx.handoffOutDir,
      });
      return {
        sessionId: snap.sessionId,
        mode: snap.mode,
        snapshotPath: snap.snapshotPath,
        prompt: redactSecrets(snap.prompt),
        includedTurns: snap.includedTurns,
        totalTurns: snap.totalTurns,
      };
    },
  ),
  {
    name: 'dev.attention',
    readOnly: true,
    description: 'Inspect pending approvals, owner_ask prompts, permissions, and blockers (strictly read-only).',
    schema: z.object({ action: z.enum(['list']).optional().default('list') }),
    async run(raw, ctx) {
      if (raw.action === 'resolve' || raw.action === 'snooze') {
        throw new Error(`dev.attention is read-only. Use "dev.attention.${raw.action}" for mutating actions.`);
      }
      z.object({ action: z.enum(['list']).optional().default('list') }).parse(raw);
      return { tool: 'dev.attention', ok: true, data: { items: await ctx.bridge.getAttention() } };
    },
  },
  defineTool(
    'dev.attention.resolve', false,
    'Resolve a notification by attentionId. For permission requests only, supply an explicit approve or deny decision.',
    z.object({ attentionId: s1(), decision: z.enum(['approve', 'deny']).optional() }),
    (a, ctx) => ctx.bridge.runAction('attention.resolve', { attentionId: a.attentionId, decision: a.decision }),
  ),
  defineTool(
    'dev.attention.snooze', false,
    'Snooze a pending DevStudio attention item for a given number of minutes.',
    z.object({ attentionId: s1(), snoozeMinutes: z.number().int().min(5).max(1440).optional().default(30) }),
    (a, ctx) => ctx.bridge.runAction('attention.snooze', { attentionId: a.attentionId, minutes: a.snoozeMinutes }),
  ),
  defineTool(
    'dev.prs', true,
    'List open pull requests with CI check status and review decisions.',
    z.object({ project: sOpt(), repo: sOpt(), sessionId: sOpt(), state: z.enum(['OPEN', 'MERGED', 'CLOSED', 'ALL']).optional() }),
    async (a, ctx) => ({ prs: await ctx.bridge.getPrs({ project: a.project, repo: a.repo, sessionId: a.sessionId, state: a.state ?? 'OPEN' }) }),
  ),
  defineTool(
    'dev.projects', true,
    'List registered workspace projects, repo paths, hosts, test commands, and role-model mappings.',
    z.object({}),
    async (_a, ctx) => ({ projects: await ctx.bridge.listProjects() }),
  ),
  defineTool(
    'dev.usage', true,
    'Inspect live 5h/7d rate limits, today tokens, burn rate, and usage anomalies.',
    z.object({ period: z.enum(['5h', '7d', 'today', 'all']).optional().default('all') }),
    (a, ctx) => ctx.bridge.getUsage(a.period),
  ),
  defineTool(
    'files.search', true,
    'Search files strictly within a registered workspace project repository (read-only).',
    z.object({ project: s1(), query: s1() }),
    async (a, ctx) => {
      const project = await requireRegisteredRepo(ctx, a.project);
      const matches = [];
      for (const m of await ctx.bridge.searchFiles(project.repoPath, a.query)) {
        if (matches.length >= 50) break;
        try {
          const safeRel = assertSafeRepoRelPath(project.repoPath, m.relPath);
          await assertRealpathContained(project.repoPath, safeRel);
          matches.push({ ...m, relPath: safeRel, preview: m.preview ? redactSecrets(m.preview) : undefined });
        } catch { /* drop blocked secret or symlink-escaping match */ }
      }
      return { project: project.id, repoPath: project.repoPath, matches };
    },
  ),
  defineTool(
    'files.read', true,
    'Read a line snippet from a file strictly within a registered workspace project repository (read-only).',
    z.object({ project: s1(), path: s1(), startLine: z.number().int().min(1).optional(), endLine: z.number().int().min(1).optional() }),
    async (a, ctx) => {
      const project = await requireRegisteredRepo(ctx, a.project);
      const safeRel = assertSafeRepoRelPath(project.repoPath, a.path);
      const containedRel = (await assertRealpathContained(project.repoPath, safeRel)) ?? safeRel;
      const snippet = await ctx.bridge.readFileSnippet(project.repoPath, containedRel, a.startLine, a.endLine);
      if (!snippet) throw new Error(`File "${safeRel}" not found in "${project.id}".`);
      return { ...snippet, content: redactSecrets(snippet.content) };
    },
  ),
  defineTool(
    'memory.remember', false,
    'Persist a developer or repository workflow preference (test command, preferred lead/review models, branch convention, repo alias).',
    z.object({ key: s1().max(80), value: s1().max(500), scope: z.enum(['global', 'project']).optional(), project: sOpt() }),
    async (a, ctx) =>
      ctx.store.upsertMemoryFact({ scope: a.scope ?? (a.project ? 'project' : 'global'), project: a.project, key: a.key, value: redactSecrets(a.value), source: 'user' }),
  ),
  defineTool(
    'memory.forget', false,
    'Remove a previously stored developer or repo preference by id or key.',
    z.object({ idOrKey: s1(), project: sOpt() }),
    async (a, ctx) => ({ removed: ctx.store.deleteMemoryFact(a.idOrKey, a.project), idOrKey: a.idOrKey }),
  ),
  defineTool(
    'ask', false,
    'Emit structured interactive choices or a decision card when developer input is genuinely needed. Automatically prevents duplicate questions on the same topic.',
    z.object({
      topic: s1().max(80).optional(),
      question: s1().max(600),
      cardKind: z.enum(['pr_merge', 'permission', 'choice', 'free_text', 'confirm']).optional(),
      options: z.array(z.union([s1().max(60), z.object({ id: s1().max(64), label: s1().max(60), tone: z.enum(['primary', 'danger', 'neutral']).optional() })])).max(5).optional(),
      freeText: z.boolean().optional(),
      devSession: sOpt(),
      prUrl: sOpt(),
      attentionId: sOpt(),
      remember: z.object({ label: s1().max(80), key: s1().max(80).optional(), value: s1().max(300).optional(), scope: z.enum(['global', 'project']).optional(), project: sOpt() }).optional(),
    }),
    async (a, ctx) => {
      if (a.cardKind === 'permission' && !a.attentionId) throw new Error('Permission cards require an attention ID.');
      if (a.cardKind === 'pr_merge' && (!a.devSession || !a.prUrl)) throw new Error('PR cards require a session and PR URL.');
      const topic = (a.topic ?? a.question.slice(0, 48)).trim().toLowerCase();
      if (ctx.store.wasAskedRecently(topic, ASK_DUPLICATE_WINDOW_MS, ctx.now())) return { skipped: true, reason: 'duplicate_topic', topic };
      ctx.store.recordAskedTopic(topic, a.question);

      const normalizedOptions: CardOption[] = (a.options ?? []).map((opt, idx) =>
        typeof opt === 'string'
          ? { id: `opt_${idx + 1}`, label: redactSecrets(opt), tone: idx === 0 ? 'primary' : 'neutral' }
          : { id: opt.id, label: redactSecrets(opt.label), tone: opt.tone ?? (idx === 0 ? 'primary' : 'neutral') },
      );

      if (a.cardKind) {
        const cardId = `card_${crypto.randomBytes(6).toString('hex')}`;
        const meta: Record<string, [Effect[], string[]]> = {
          pr_merge: [['merge'], ['Merge pull request']],
          permission: [['execute'], ['Execute tool permission']],
        };
        const [effects, effectLabels] = meta[a.cardKind] ?? [['write'], ['Developer decision']];
        const event = ctx.store.appendEvent({
          type: 'card', cardId, cardKind: a.cardKind as DecisionCardKind, summary: redactSecrets(a.question),
          effects, effectLabels, expiresAt: new Date(ctx.now().getTime() + 24 * 3_600_000).toISOString(),
          options: normalizedOptions.length ? normalizedOptions : undefined,
          freeText: a.freeText ?? a.cardKind !== 'permission', devSession: a.devSession, prUrl: a.prUrl, attentionId: a.attentionId, remember: a.remember,
        }) as CardEvent;
        ctx.emittedCards.push(event);
        return { emitted: 'card', cardId, topic };
      }

      const choices: Choice[] = normalizedOptions.map((o) => ({ id: o.id, label: o.label }));
      ctx.emittedChoices.push(...choices);
      return { emitted: 'choices', choices, topic };
    },
  ),
];

export const DEV_TOOL_MAP = new Map<string, ToolSpec>(DEV_TOOLS.map((t) => [t.name, t]));

export async function executeDevTool(name: string, args: Record<string, unknown>, ctx: ToolExecutionContext): Promise<ToolResult> {
  const spec = DEV_TOOL_MAP.get(name);
  if (!spec) return { tool: name, ok: false, error: `Unknown tool "${name}".` };
  try {
    return await spec.run(args ?? {}, ctx);
  } catch (err) {
    return { tool: name, ok: false, error: redactSecrets(err instanceof Error ? err.message : String(err)) };
  }
}

export function formatToolCatalogPrompt(): string {
  return DEV_TOOLS.map((t) => `- ${t.name} (${t.readOnly ? 'read-only' : 'mutating'}): ${t.description}`).join('\n');
}
