/**
 * Dev Control-Tower Tool Set (12 tool groups / 14 actions) for Dev Latte:
 *   1. dev.start       — start a DevStudio session or tracked cross-family build/ship work
 *   2. dev.status      — running works, active sessions, recently finished/blocked summary
 *   3. dev.stop        — stop a session or tracked dev work
 *   4. dev.steer       — inject follow-up instructions into a running session/work
 *   5. dev.sessions    — list/filter sessions or read recent turns of one session
 *   6. dev.attention   — inspect pending approvals, owner_ask, permissions, blockers (and optionally resolve/snooze)
 *   7. dev.prs         — list open PRs with CI check & review status
 *   8. dev.projects    — list registered projects and role-model mappings
 *   9. dev.usage       — live 5h/7d rate limits, today's tokens, burn rate, anomalies
 *  10. files.search / files.read — strictly read-only, confined to registered workspace repos
 *  11. memory.remember / memory.forget — persist/remove developer & repo preferences
 *  12. ask             — emit structured interactive choices or decision card when owner decision is genuinely needed
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import type { DevProjectInfo, DevStudioBridge } from './bridge.js';
import type { DevWorkTracker } from './dev-work.js';
import { redactSecrets } from './redact.js';
import type { LatteStore } from './store.js';
import {
  ACTIVE_WORK_PHASES,
  type CardEvent,
  type CardOption,
  type Choice,
  type DecisionCardKind,
  type Effect,
} from './types.js';

export interface ToolExecutionContext {
  bridge: DevStudioBridge;
  store: LatteStore;
  works: DevWorkTracker;
  now: () => Date;
  /** Emitted cards/choices collected during tool execution so Chief can attach or reference them. */
  emittedCards: CardEvent[];
  emittedChoices: Choice[];
}

export interface ToolResult {
  tool: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface ToolSpec {
  name: string;
  readOnly: boolean;
  description: string;
  schema: z.ZodTypeAny;
  run: (args: Record<string, unknown>, ctx: ToolExecutionContext) => Promise<ToolResult>;
}

const DevStartSchema = z.object({
  project: z.string().min(1),
  task: z.string().min(1),
  title: z.string().optional(),
  mode: z.enum(['session', 'build', 'ship']).optional(),
  members: z.array(z.string().min(1)).max(4).optional(),
  discuss: z.boolean().optional(),
});

const DevStatusSchema = z.object({
  project: z.string().optional(),
});

const DevStopSchema = z.object({
  target: z.string().min(1).describe('Work ID or session ID to stop'),
  reason: z.string().optional(),
});

const DevSteerSchema = z.object({
  target: z.string().min(1).describe('Work ID or session ID to steer'),
  instruction: z.string().min(1),
});

const DevSessionsSchema = z.object({
  sessionId: z.string().optional(),
  project: z.string().optional(),
  host: z.string().optional(),
  status: z
    .enum(['active', 'all', 'idle', 'running', 'waiting_permission', 'waiting_owner', 'blocked', 'done', 'failed', 'stopped', 'archived'])
    .optional(),
  limit: z.number().int().min(1).max(100).optional(),
});

const DevAttentionListSchema = z.object({
  action: z.enum(['list']).optional().default('list'),
});

const DevAttentionResolveSchema = z.object({
  attentionId: z.string().min(1),
  decision: z.string().optional().default('approve'),
});

const DevAttentionSnoozeSchema = z.object({
  attentionId: z.string().min(1),
  snoozeMinutes: z.number().int().min(5).max(1440).optional().default(30),
});

const DevPrsSchema = z.object({
  project: z.string().optional(),
  repo: z.string().optional(),
  sessionId: z.string().optional(),
  state: z.enum(['OPEN', 'MERGED', 'CLOSED', 'ALL']).optional(),
});

const DevProjectsSchema = z.object({});

const DevUsageSchema = z.object({
  period: z.enum(['5h', '7d', 'today', 'all']).optional().default('all'),
});

const FilesSearchSchema = z.object({
  project: z.string().min(1),
  query: z.string().min(1),
});

const FilesReadSchema = z.object({
  project: z.string().min(1),
  path: z.string().min(1),
  startLine: z.number().int().min(1).optional(),
  endLine: z.number().int().min(1).optional(),
});

const MemoryRememberSchema = z.object({
  key: z.string().min(1).max(80),
  value: z.string().min(1).max(500),
  scope: z.enum(['global', 'project']).optional(),
  project: z.string().optional(),
});

const MemoryForgetSchema = z.object({
  idOrKey: z.string().min(1),
  project: z.string().optional(),
});

const AskSchema = z.object({
  topic: z.string().min(1).max(80).optional(),
  question: z.string().min(1).max(600),
  cardKind: z.enum(['pr_merge', 'permission', 'choice', 'free_text', 'confirm']).optional(),
  options: z
    .array(
      z.union([
        z.string().min(1).max(60),
        z.object({
          id: z.string().min(1).max(64),
          label: z.string().min(1).max(60),
          tone: z.enum(['primary', 'danger', 'neutral']).optional(),
        }),
      ]),
    )
    .max(5)
    .optional(),
  freeText: z.boolean().optional(),
  devSession: z.string().optional(),
  prUrl: z.string().optional(),
  remember: z
    .object({
      label: z.string().min(1).max(80),
      key: z.string().min(1).max(80).optional(),
      value: z.string().min(1).max(300).optional(),
      scope: z.enum(['global', 'project']).optional(),
      project: z.string().optional(),
    })
    .optional(),
});

async function resolveRegisteredRepo(
  projects: DevProjectInfo[],
  projectQuery: string,
): Promise<DevProjectInfo | null> {
  const norm = projectQuery.trim().toLowerCase();
  return (
    projects.find((p) => p.id.toLowerCase() === norm) ??
    projects.find((p) => p.name.toLowerCase() === norm) ??
    projects.find((p) => path.resolve(p.repoPath).toLowerCase() === path.resolve(projectQuery).toLowerCase()) ??
    null
  );
}

const SECRET_BASENAME_RE = [
  /^\.env(?:\..+)?$/i,
  /\.(?:pem|p8|key|p12|pfx)$/i,
  /^id_rsa(?:\..*)?$/i,
  /^id_ed25519(?:\..*)?$/i,
  /^\.netrc$/i,
  /^\.npmrc$/i,
  /^credentials\.json$/i,
];

const SECRET_DIR_SEGMENTS = new Set(['.aws', '.ssh', '.gnupg', '.ax-devstudio', '.claude']);

export function isBlockedSecretFilePath(candidate: string): boolean {
  const normalized = candidate.replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized) return false;
  const segments = normalized.split('/').filter(Boolean).map((s) => s.toLowerCase());
  const base = segments.at(-1) ?? '';
  for (const re of SECRET_BASENAME_RE) {
    if (re.test(base)) return true;
  }
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i]!;
    const next = segments[i + 1];
    if (SECRET_DIR_SEGMENTS.has(seg)) return true;
    if (seg === '.git' && next === 'config') return true;
    if (seg === '.codex' && next === 'auth.json') return true;
    if (seg === '.docker' && next === 'config.json') return true;
    if (seg === '.kube' && next === 'config') return true;
  }
  return false;
}

/** Confines `relPath` strictly inside `repoRoot` (blocks absolute paths, `..` traversal, and secret paths). */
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
  if (isBlockedSecretFilePath(rel)) {
    throw new Error(`Blocked sensitive file path: "${relPath}".`);
  }
  return rel;
}

/**
 * Verifies realpath containment against `repoRoot` when `repoRoot` exists on disk,
 * preventing symlink escapes and symlinked secret file reads.
 */
async function assertRealpathContained(repoRoot: string, safeRel: string): Promise<string | null> {
  let realRoot: string;
  try {
    realRoot = await fs.realpath(path.resolve(repoRoot));
  } catch {
    // Virtual / in-memory repo (e.g. unit test mock bridge)
    return null;
  }
  const candidate = path.resolve(realRoot, safeRel);
  let realTarget: string;
  try {
    realTarget = await fs.realpath(candidate);
  } catch {
    return null;
  }
  if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`Symlink escape blocked: "${safeRel}" resolves outside repository root.`);
  }
  const relFromRealRoot = path.relative(realRoot, realTarget);
  if (isBlockedSecretFilePath(relFromRealRoot) || isBlockedSecretFilePath(realTarget)) {
    throw new Error(`Blocked sensitive file path: "${safeRel}".`);
  }
  return relFromRealRoot;
}

const ASK_DUPLICATE_WINDOW_MS = 60 * 60_000;

export const DEV_TOOLS: readonly ToolSpec[] = [
  {
    name: 'dev.start',
    readOnly: false,
    description:
      'Start a tracked DevStudio session or multi-phase cross-family build/ship workflow with project grounding and memory preferences.',
    schema: DevStartSchema,
    async run(raw, ctx) {
      const args = DevStartSchema.parse(raw);
      const work = await ctx.works.startWork({
        project: args.project,
        task: args.task,
        title: args.title,
        mode: args.mode,
        members: args.members,
        discuss: args.discuss,
      });
      return { tool: 'dev.start', ok: true, data: work };
    },
  },
  {
    name: 'dev.status',
    readOnly: true,
    description:
      'Get current control-tower overview: running/waiting dev works, active sessions, recently finished/blocked items, open attention count, and hosts.',
    schema: DevStatusSchema,
    async run(raw, ctx) {
      const args = DevStatusSchema.parse(raw);
      const [sessions, attention, hosts] = await Promise.all([
        ctx.bridge.listSessions({ project: args.project, status: 'all', limit: 30 }),
        ctx.bridge.getAttention(),
        ctx.bridge.listHosts(),
      ]);
      const allWorks = ctx.works.listWorks({ project: args.project, limit: 30 });
      const activeWorks = allWorks.filter((w) => ACTIVE_WORK_PHASES.has(w.phase) || w.phase === 'needs_owner');
      const recentFinished = allWorks
        .filter((w) => w.phase === 'done' || w.phase === 'failed' || w.phase === 'stopped')
        .slice(0, 5);
      const activeSessions = sessions.filter((s) =>
        ['running', 'waiting_permission', 'waiting_owner', 'blocked'].includes(s.status),
      );
      return {
        tool: 'dev.status',
        ok: true,
        data: {
          activeWorks,
          recentFinished,
          activeSessions,
          totalSessions: sessions.length,
          openAttentionCount: attention.length,
          openAttention: attention.slice(0, 10),
          hosts,
        },
      };
    },
  },
  {
    name: 'dev.stop',
    readOnly: false,
    description: 'Stop a running DevStudio session or tracked dev work by workId or sessionId.',
    schema: DevStopSchema,
    async run(raw, ctx) {
      const args = DevStopSchema.parse(raw);
      const work = await ctx.works.stopWork(args.target, args.reason);
      return {
        tool: 'dev.stop',
        ok: true,
        data: { target: args.target, stopped: true, work },
      };
    },
  },
  {
    name: 'dev.steer',
    readOnly: false,
    description: 'Inject follow-up instructions into a running DevStudio session or tracked dev work.',
    schema: DevSteerSchema,
    async run(raw, ctx) {
      const args = DevSteerSchema.parse(raw);
      const work = await ctx.works.steerWork(args.target, args.instruction);
      return {
        tool: 'dev.steer',
        ok: true,
        data: { target: args.target, steered: true, work },
      };
    },
  },
  {
    name: 'dev.sessions',
    readOnly: true,
    description:
      'List/filter DevStudio sessions, OR pass `sessionId` to inspect recent turns, diff summary, and last error of a specific session.',
    schema: DevSessionsSchema,
    async run(raw, ctx) {
      const args = DevSessionsSchema.parse(raw);
      if (args.sessionId) {
        const detail = await ctx.bridge.getSessionDetail(args.sessionId, {
          limit: args.limit ?? 20,
          peek: true,
        });
        if (!detail) {
          return { tool: 'dev.sessions', ok: false, error: `Session "${args.sessionId}" not found.` };
        }
        return {
          tool: 'dev.sessions',
          ok: true,
          data: {
            ...detail,
            turns: detail.turns.map((t) => ({ ...t, text: redactSecrets(t.text) })),
          },
        };
      }
      const sessions = await ctx.bridge.listSessions({
        project: args.project,
        host: args.host,
        status: args.status ?? 'active',
        limit: args.limit ?? 25,
      });
      return { tool: 'dev.sessions', ok: true, data: { sessions } };
    },
  },
  {
    name: 'dev.attention',
    readOnly: true,
    description:
      'Inspect pending approvals, owner_ask prompts, permissions, and blockers (strictly read-only).',
    schema: DevAttentionListSchema,
    async run(raw, ctx) {
      if (raw.action === 'resolve' || raw.action === 'snooze') {
        return {
          tool: 'dev.attention',
          ok: false,
          error: `dev.attention is read-only. Use "dev.attention.${raw.action}" for mutating actions.`,
        };
      }
      DevAttentionListSchema.parse(raw);
      const items = await ctx.bridge.getAttention();
      return { tool: 'dev.attention', ok: true, data: { items } };
    },
  },
  {
    name: 'dev.attention.resolve',
    readOnly: false,
    description: 'Resolve (approve/deny) a pending DevStudio attention item by attentionId.',
    schema: DevAttentionResolveSchema,
    async run(raw, ctx) {
      const args = DevAttentionResolveSchema.parse(raw);
      const res = await ctx.bridge.runAction('attention.resolve', {
        attentionId: args.attentionId,
        decision: args.decision,
      });
      return { tool: 'dev.attention.resolve', ok: true, data: res };
    },
  },
  {
    name: 'dev.attention.snooze',
    readOnly: false,
    description: 'Snooze a pending DevStudio attention item for a given number of minutes.',
    schema: DevAttentionSnoozeSchema,
    async run(raw, ctx) {
      const args = DevAttentionSnoozeSchema.parse(raw);
      const res = await ctx.bridge.runAction('attention.snooze', {
        attentionId: args.attentionId,
        minutes: args.snoozeMinutes,
      });
      return { tool: 'dev.attention.snooze', ok: true, data: res };
    },
  },
  {
    name: 'dev.prs',
    readOnly: true,
    description: 'List open pull requests with CI check status and review decisions.',
    schema: DevPrsSchema,
    async run(raw, ctx) {
      const args = DevPrsSchema.parse(raw);
      const prs = await ctx.bridge.getPrs({
        project: args.project,
        repo: args.repo,
        sessionId: args.sessionId,
        state: args.state ?? 'OPEN',
      });
      return { tool: 'dev.prs', ok: true, data: { prs } };
    },
  },
  {
    name: 'dev.projects',
    readOnly: true,
    description: 'List registered workspace projects, repo paths, hosts, test commands, and role-model mappings.',
    schema: DevProjectsSchema,
    async run(_raw, ctx) {
      const projects = await ctx.bridge.listProjects();
      return { tool: 'dev.projects', ok: true, data: { projects } };
    },
  },
  {
    name: 'dev.usage',
    readOnly: true,
    description: 'Inspect live 5h/7d rate limits, today tokens, burn rate, and usage anomalies.',
    schema: DevUsageSchema,
    async run(raw, ctx) {
      const args = DevUsageSchema.parse(raw);
      const snapshot = await ctx.bridge.getUsage(args.period);
      return { tool: 'dev.usage', ok: true, data: snapshot };
    },
  },
  {
    name: 'files.search',
    readOnly: true,
    description: 'Search files strictly within a registered workspace project repository (read-only).',
    schema: FilesSearchSchema,
    async run(raw, ctx) {
      const args = FilesSearchSchema.parse(raw);
      const projects = await ctx.bridge.listProjects();
      const project = await resolveRegisteredRepo(projects, args.project);
      if (!project) {
        return {
          tool: 'files.search',
          ok: false,
          error: `Project "${args.project}" is not a registered workspace repo.`,
        };
      }
      const rawMatches = await ctx.bridge.searchFiles(project.repoPath, args.query);
      const filtered = [];
      for (const m of rawMatches) {
        if (filtered.length >= 50) break;
        try {
          const safeRel = assertSafeRepoRelPath(project.repoPath, m.relPath);
          await assertRealpathContained(project.repoPath, safeRel);
          filtered.push({
            ...m,
            relPath: safeRel,
            preview: m.preview ? redactSecrets(m.preview) : undefined,
          });
        } catch {
          // Drop any blocked secret or symlink-escaping match
        }
      }
      return {
        tool: 'files.search',
        ok: true,
        data: {
          project: project.id,
          repoPath: project.repoPath,
          matches: filtered,
        },
      };
    },
  },
  {
    name: 'files.read',
    readOnly: true,
    description: 'Read a line snippet from a file strictly within a registered workspace project repository (read-only).',
    schema: FilesReadSchema,
    async run(raw, ctx) {
      const args = FilesReadSchema.parse(raw);
      const projects = await ctx.bridge.listProjects();
      const project = await resolveRegisteredRepo(projects, args.project);
      if (!project) {
        return {
          tool: 'files.read',
          ok: false,
          error: `Project "${args.project}" is not a registered workspace repo.`,
        };
      }
      const safeRel = assertSafeRepoRelPath(project.repoPath, args.path);
      const containedRel = (await assertRealpathContained(project.repoPath, safeRel)) ?? safeRel;
      const snippet = await ctx.bridge.readFileSnippet(
        project.repoPath,
        containedRel,
        args.startLine,
        args.endLine,
      );
      if (!snippet) {
        return { tool: 'files.read', ok: false, error: `File "${safeRel}" not found in "${project.id}".` };
      }
      return {
        tool: 'files.read',
        ok: true,
        data: {
          ...snippet,
          content: redactSecrets(snippet.content),
        },
      };
    },
  },
  {
    name: 'memory.remember',
    readOnly: false,
    description:
      'Persist a developer or repository workflow preference (test command, preferred lead/review models, branch convention, repo alias).',
    schema: MemoryRememberSchema,
    async run(raw, ctx) {
      const args = MemoryRememberSchema.parse(raw);
      const fact = ctx.store.upsertMemoryFact({
        scope: args.scope ?? (args.project ? 'project' : 'global'),
        project: args.project,
        key: args.key,
        value: redactSecrets(args.value),
        source: 'user',
      });
      return { tool: 'memory.remember', ok: true, data: fact };
    },
  },
  {
    name: 'memory.forget',
    readOnly: false,
    description: 'Remove a previously stored developer or repo preference by id or key.',
    schema: MemoryForgetSchema,
    async run(raw, ctx) {
      const args = MemoryForgetSchema.parse(raw);
      const removed = ctx.store.deleteMemoryFact(args.idOrKey, args.project);
      return { tool: 'memory.forget', ok: true, data: { removed, idOrKey: args.idOrKey } };
    },
  },
  {
    name: 'ask',
    readOnly: false,
    description:
      'Emit structured interactive choices or a decision card when developer input is genuinely needed. Automatically prevents duplicate questions on the same topic.',
    schema: AskSchema,
    async run(raw, ctx) {
      const args = AskSchema.parse(raw);
      const topic = (args.topic ?? args.question.slice(0, 48)).trim().toLowerCase();
      if (ctx.store.wasAskedRecently(topic, ASK_DUPLICATE_WINDOW_MS, ctx.now())) {
        return {
          tool: 'ask',
          ok: true,
          data: { skipped: true, reason: 'duplicate_topic', topic },
        };
      }
      ctx.store.recordAskedTopic(topic, args.question);

      const normalizedOptions: CardOption[] = (args.options ?? []).map((opt, idx) =>
        typeof opt === 'string'
          ? { id: `opt_${idx + 1}`, label: redactSecrets(opt), tone: idx === 0 ? 'primary' : 'neutral' }
          : { id: opt.id, label: redactSecrets(opt.label), tone: opt.tone ?? (idx === 0 ? 'primary' : 'neutral') },
      );

      if (args.cardKind) {
        const cardId = `card_${crypto.randomBytes(6).toString('hex')}`;
        const expiresAt = new Date(ctx.now().getTime() + 24 * 3_600_000).toISOString();
        const effects: Effect[] =
          args.cardKind === 'pr_merge'
            ? ['merge']
            : args.cardKind === 'permission'
              ? ['execute']
              : ['write'];
        const effectLabels =
          args.cardKind === 'pr_merge'
            ? ['Merge pull request']
            : args.cardKind === 'permission'
              ? ['Execute tool permission']
              : ['Developer decision'];

        const event = ctx.store.appendEvent({
          type: 'card',
          cardId,
          cardKind: args.cardKind as DecisionCardKind,
          summary: redactSecrets(args.question),
          effects,
          effectLabels,
          expiresAt,
          options: normalizedOptions.length ? normalizedOptions : undefined,
          freeText: args.freeText ?? args.cardKind !== 'permission',
          devSession: args.devSession,
          prUrl: args.prUrl,
          remember: args.remember,
        }) as CardEvent;
        ctx.emittedCards.push(event);
        return { tool: 'ask', ok: true, data: { emitted: 'card', cardId, topic } };
      }

      const choices: Choice[] = normalizedOptions.map((o) => ({ id: o.id, label: o.label }));
      ctx.emittedChoices.push(...choices);
      return { tool: 'ask', ok: true, data: { emitted: 'choices', choices, topic } };
    },
  },
];

export const DEV_TOOL_MAP = new Map<string, ToolSpec>(DEV_TOOLS.map((t) => [t.name, t]));

export async function executeDevTool(
  name: string,
  args: Record<string, unknown>,
  ctx: ToolExecutionContext,
): Promise<ToolResult> {
  const spec = DEV_TOOL_MAP.get(name);
  if (!spec) {
    return { tool: name, ok: false, error: `Unknown tool "${name}".` };
  }
  try {
    return await spec.run(args ?? {}, ctx);
  } catch (err) {
    return {
      tool: name,
      ok: false,
      error: redactSecrets(err instanceof Error ? err.message : String(err)),
    };
  }
}

export function formatToolCatalogPrompt(): string {
  return DEV_TOOLS.map(
    (t) => `- ${t.name} (${t.readOnly ? 'read-only' : 'mutating'}): ${t.description}`,
  ).join('\n');
}
