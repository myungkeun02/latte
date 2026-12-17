import type {
  DevAttentionItem,
  DevHostInfo,
  DevProjectInfo,
  DevPullRequest,
  DevSessionDetail,
  DevSessionSummary,
  DevStudioBridge,
  DevSummaryEvent,
  DevUsageSnapshot,
  FileSearchMatch,
  FileSnippet,
  LlmCompletionRequest,
  LlmCompletionResponse,
  LlmExecutor,
} from '../src/bridge.js';

export interface MockBridgeState {
  projects: DevProjectInfo[];
  hosts: DevHostInfo[];
  sessions: DevSessionDetail[];
  attention: DevAttentionItem[];
  prs: DevPullRequest[];
  usage: DevUsageSnapshot;
  files: Record<string, string>;
  actions: { action: string; body: Record<string, unknown> }[];
  listeners: Set<(ev: DevSummaryEvent) => void>;
}

export function createMockBridge(overrides: Partial<MockBridgeState> = {}): {
  bridge: DevStudioBridge;
  state: MockBridgeState;
  emitSummary: (ev: DevSummaryEvent) => void;
} {
  const state: MockBridgeState = {
    projects: overrides.projects ?? [
      {
        id: 'api-server',
        name: 'API Server',
        repoPath: '/workspace/api-server',
        host: 'local',
        defaultBranch: 'main',
        roleModels: { lead: 'claude', review: 'codex' },
        testCommand: 'pnpm test',
        rules: ['Always run pnpm test before opening a PR'],
      },
      {
        id: 'web-client',
        name: 'Web Client',
        repoPath: '/workspace/web-client',
        host: 'local',
        defaultBranch: 'main',
        roleModels: { lead: 'gemini', review: 'claude' },
      },
    ],
    hosts: overrides.hosts ?? [
      { id: 'local', name: 'Local Mac', online: true, local: true, agents: ['claude', 'codex', 'gemini'], activeSessions: 1 },
    ],
    sessions: overrides.sessions ?? [
      {
        id: 'local/sess-1',
        host: 'local',
        project: 'api-server',
        repoPath: '/workspace/api-server',
        branch: 'feat/jwt-refresh',
        title: 'Fix JWT refresh race condition',
        model: 'claude',
        status: 'running',
        summary: 'Updating src/auth/jwt.ts:42',
        updatedAt: '2026-06-01T10:00:00.000Z',
        turns: [
          { role: 'user', text: 'Fix token refresh race in src/auth/jwt.ts', at: '2026-06-01T09:55:00.000Z' },
          { role: 'assistant', text: 'Inspecting src/auth/jwt.ts:42 — adding mutex lock.', at: '2026-06-01T09:58:00.000Z' },
        ],
      },
    ],
    attention: overrides.attention ?? [
      {
        id: 'att-1',
        kind: 'permission',
        sessionId: 'local/sess-1',
        project: 'api-server',
        title: 'Allow running database migration test',
        detail: 'Session wants to run `pnpm test:integration`',
        urgent: true,
        createdAt: '2026-06-01T10:01:00.000Z',
      },
    ],
    prs: overrides.prs ?? [
      {
        number: 42,
        title: 'Fix JWT refresh race condition',
        url: 'https://github.com/acme/api-server/pull/42',
        repo: 'acme/api-server',
        project: 'api-server',
        branch: 'feat/jwt-refresh',
        baseBranch: 'main',
        state: 'OPEN',
        ciStatus: 'passing',
        reviewDecision: 'APPROVED',
        sessionId: 'local/sess-1',
        updatedAt: '2026-06-01T10:02:00.000Z',
      },
    ],
    usage: overrides.usage ?? {
      period: 'all',
      capturedAt: '2026-06-01T10:00:00.000Z',
      providers: [
        { provider: 'claude', fiveHourPct: 42, sevenDayPct: 28, todayTokens: 125_000, burnRatePerHour: 18_000 },
        { provider: 'codex', fiveHourPct: 15, sevenDayPct: 10, todayTokens: 40_000, burnRatePerHour: 6_000 },
      ],
      totalTodayTokens: 165_000,
    },
    files: overrides.files ?? {
      '/workspace/api-server/src/auth/jwt.ts': [
        'export interface TokenPair { access: string; refresh: string; }',
        'export async function refreshJwt(token: string): Promise<TokenPair> {',
        '  // line 3: verify token',
        '  return { access: "ok", refresh: token };',
        '}',
      ].join('\n'),
    },
    actions: [],
    listeners: new Set(),
  };

  let createdCounter = 10;

  const bridge: DevStudioBridge = {
    async listSessions(opts) {
      let list: DevSessionSummary[] = state.sessions;
      if (opts?.project) list = list.filter((s) => s.project === opts.project);
      if (opts?.host) list = list.filter((s) => s.host === opts.host);
      if (opts?.status && opts.status !== 'all') {
        if (opts.status === 'active') {
          list = list.filter((s) => !['done', 'stopped', 'archived'].includes(s.status));
        } else {
          list = list.filter((s) => s.status === opts.status);
        }
      }
      return opts?.limit ? list.slice(0, opts.limit) : list;
    },
    async getSessionDetail(id, opts) {
      const found = state.sessions.find((s) => s.id === id);
      if (!found) return null;
      const turns = opts?.limit ? found.turns.slice(-opts.limit) : found.turns;
      return { ...found, turns };
    },
    async runAction(action, body) {
      state.actions.push({ action, body });
      if (action === 'create') {
        const sessionId = `local/sess-${++createdCounter}`;
        state.sessions.push({
          id: sessionId,
          host: String(body.host ?? 'local'),
          project: String(body.project ?? 'api-server'),
          repoPath: String(body.repoPath ?? '/workspace/api-server'),
          title: String(body.title ?? 'New session'),
          model: String(body.model ?? 'claude'),
          status: 'running',
          updatedAt: new Date().toISOString(),
          turns: [],
        });
        return { ok: true, sessionId };
      }
      return { ok: true, action, ...body };
    },
    async getAttention() {
      return state.attention;
    },
    async getPrs(opts) {
      let list = state.prs;
      if (opts?.project) list = list.filter((p) => p.project === opts.project);
      if (opts?.repo) list = list.filter((p) => p.repo === opts.repo);
      if (opts?.sessionId) list = list.filter((p) => p.sessionId === opts.sessionId);
      if (opts?.state && opts.state !== 'ALL') list = list.filter((p) => p.state === opts.state);
      return list;
    },
    async getUsage(period = 'all') {
      return { ...state.usage, period };
    },
    async listProjects() {
      return state.projects;
    },
    async listHosts() {
      return state.hosts;
    },
    subscribeSummaries(cb) {
      state.listeners.add(cb);
      return () => {
        state.listeners.delete(cb);
      };
    },
    async searchFiles(repoPath, q) {
      const matches: FileSearchMatch[] = [];
      const prefix = `${repoPath.replace(/\/+$/, '')}/`;
      for (const [fullPath, content] of Object.entries(state.files)) {
        if (!fullPath.startsWith(prefix)) continue;
        const relPath = fullPath.slice(prefix.length);
        const lines = content.split('\n');
        lines.forEach((line, idx) => {
          if (line.toLowerCase().includes(q.toLowerCase()) || relPath.toLowerCase().includes(q.toLowerCase())) {
            matches.push({ relPath, line: idx + 1, preview: line.trim() });
          }
        });
      }
      return matches;
    },
    async readFileSnippet(repoPath, relPath, startLine = 1, endLine = 200) {
      const fullPath = `${repoPath.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`;
      const content = state.files[fullPath];
      if (content === undefined) return null;
      const lines = content.split('\n');
      const start = Math.max(1, startLine);
      const end = Math.min(lines.length, endLine);
      const snippet: FileSnippet = {
        repoPath,
        relPath,
        startLine: start,
        endLine: end,
        totalLines: lines.length,
        content: lines.slice(start - 1, end).join('\n'),
      };
      return snippet;
    },
  };

  return {
    bridge,
    state,
    emitSummary: (ev) => {
      for (const fn of state.listeners) fn(ev);
    },
  };
}

export function createScriptedLlm(
  handler: (req: LlmCompletionRequest, callIndex: number) => LlmCompletionResponse | Promise<LlmCompletionResponse>,
): { llm: LlmExecutor; calls: LlmCompletionRequest[] } {
  const calls: LlmCompletionRequest[] = [];
  const llm: LlmExecutor = {
    async complete(req) {
      const idx = calls.length;
      calls.push(req);
      return handler(req, idx);
    },
  };
  return { llm, calls };
}
