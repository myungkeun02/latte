/**
 * Owner-editable Dev Studio project registry (`<axHome>/dev-studio/projects.json`) and
 * project-level coordinator orchestration instructions.
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { ACP_VENDORS } from './agents/acp-registry.js';
import { parseTestCommand } from './collab.js';
import { recommendOrchestrationRoles } from './harness.js';
import { maskSecrets } from './instructions.js';
import { FAMILY_KO, modelFamily } from './external-hooks.js';
import { oneLine, writeJsonAtomic } from './internal/json-store.js';
import { hasBlockedPathFragment } from './scanner.js';
import { DEV_VENDORS, devModels, resolveDevModel, resolveSpokenDevModel, type DevModelOption, type DevSessionSource, type Vendor } from './types.js';

export type DevProjectOrchestrationMode = 'visible' | 'background' | 'off';

export interface DevProjectRoles {
  coordinator: string;
  ui: string[];
  backend: string[];
  review: string[];
  other?: string[];
}

export interface DevStudioProject {
  id: string; name: string; aliases?: string[]; host: string; folder?: string;
  repos: string[]; primaryRepo: string; roles: DevProjectRoles;
  orchestration: DevProjectOrchestrationMode; worktree: boolean;
  testCommand?: string; notes?: string; botProjectId?: string; ghUser?: string;
  mainSessionId?: string; createdAt: string; updatedAt: string;
  sessionCount?: number; activeCount?: number;
}
export type DevProjectRecord = DevStudioProject;

export const PROJECT_ID_RE = /^[a-z0-9][a-z0-9-]{1,39}$/;
const HOST_ID_RE = /^[a-z0-9][a-z0-9-]{0,30}$/;
const GH_USER_RE = /^[A-Za-z0-9-]{1,39}$/;
const MAX_PROJECTS = 100;
const MAX_REPOS = 20;
const MAX_NOTES_CHARS = 2000;
const MAX_ROLE_MODELS = 8;
const MAX_MAIN_SESSION_ID_CHARS = 200;

export const COORDINATOR_VENDORS: ReadonlySet<Vendor> = new Set<Vendor>(['claude', 'codex', 'opencode']);
const NON_COORDINATOR_VENDORS: ReadonlySet<string> = new Set<string>(DEV_VENDORS.filter((v) => !COORDINATOR_VENDORS.has(v)));

export const DEFAULT_PROJECT_ROLES: Readonly<DevProjectRoles> = {
  coordinator: 'claude:opus',
  ui: ['claude:opus'],
  backend: ['opencode:opencode-go/deepseek-v4.1-flash', 'agy:gemini-4-neon-high'],
  review: ['agy:gemini-4-neon-high', 'opencode:opencode-go/deepseek-v4.1-flash', 'claude:opus'],
};

const badInput = (code: string, easy: string, status = 400): Error => Object.assign(new Error(code), { status, code, easy });
const isValidProjectPath = (p: string): boolean => p.length > 0 && p.length <= 300 && !/[\0\r\n]/.test(p) && path.isAbsolute(p) && !hasBlockedPathFragment(p);
const normalizeRepoPath = (p: string): string => (p.trim() ? path.posix.normalize(p.trim().replace(/\\/g, '/')).replace(/\/+$/, '') || '/' : '');
const cleanAliases = (arr: readonly unknown[]): string[] =>
  [...new Set(arr.filter((x): x is string => typeof x === 'string').map(oneLine).filter((x) => x.length > 0 && x.length <= 40))].slice(0, 10);

function normalizeRepoList(raw: readonly unknown[], strict: boolean): string[] {
  const out: string[] = [], seen = new Set<string>();
  for (const item of raw) {
    const p = typeof item === 'string' ? item.trim() : '';
    if (!p) continue;
    if (!isValidProjectPath(p)) { if (strict) throw badInput('invalid_repo', `허용된 절대 저장소 경로가 아니에요: ${p}`); continue; }
    const norm = normalizeRepoPath(p);
    if (!seen.has(norm)) { seen.add(norm); out.push(norm); if (out.length >= MAX_REPOS) break; }
  }
  return out;
}

function cleanModelList(v: unknown, fb: readonly string[]): string[] {
  if (!Array.isArray(v)) return [...fb];
  const out: string[] = [];
  for (const x of v) {
    const m = typeof x === 'string' ? x.trim() : '';
    if (m && !out.includes(m)) out.push(m);
    if (out.length >= MAX_ROLE_MODELS) break;
  }
  return out;
}

export function isValidMainSessionId(sessionId: string): boolean {
  const t = sessionId.trim();
  return t.length > 0 && t.length <= MAX_MAIN_SESSION_ID_CHARS && !/[\x00-\x1f\x7f]/.test(t);
}

let cachedDefaultKnownModels: ReadonlySet<string> | undefined;

export function isCoordinatorCapableModel(modelId: string, opts?: { source?: DevSessionSource; knownModels?: ReadonlySet<string> }): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  const colon = trimmed.indexOf(':');
  const vendor = (colon > 0 ? trimmed.slice(0, colon) : trimmed).toLowerCase() as Vendor;
  if (COORDINATOR_VENDORS.has(vendor)) return true;
  if (/^claude-/i.test(trimmed) && opts?.source !== 'antigravity') return true;
  if (opts?.source === 'claude-code') {
    if (NON_COORDINATOR_VENDORS.has(vendor)) return false;
    const known = opts.knownModels ?? (cachedDefaultKnownModels ??= allowedDevProjectModels({ codexEnabled: false }));
    if (!known.has(trimmed)) return true;
  }
  return false;
}

export function isCoordinatorCapableSessionModel(modelId: string, opts?: { source?: DevSessionSource; knownModels?: ReadonlySet<string> }): boolean {
  const trimmed = modelId.trim();
  if (!trimmed) return false;
  const spoken = resolveSpokenDevModel(trimmed);
  if (spoken) return isCoordinatorCapableModel(spoken.id, opts);
  const colon = trimmed.indexOf(':');
  const rawVendor = (colon > 0 ? trimmed.slice(0, colon) : trimmed).toLowerCase();
  if (NON_COORDINATOR_VENDORS.has(rawVendor)) return false;
  return isCoordinatorCapableModel(opts?.source === 'antigravity' ? trimmed : resolveDevModel(trimmed).id, opts);
}

export function isProjectMainSession(project: Pick<DevStudioProject, 'mainSessionId'> & { host?: string }, sessionId: string, hostId?: string): boolean {
  const main = project.mainSessionId?.trim();
  if (!main || !sessionId || (hostId && project.host && project.host !== hostId)) return false;
  return main === sessionId || Boolean(hostId && main === `${hostId}/${sessionId}`);
}

export function allowedDevProjectModels(opts: {
  userHome?: string; codexEnabled?: boolean; codexModel?: string | null;
  codexModels?: readonly (string | null | undefined)[]; models?: readonly DevModelOption[];
} = {}): Set<string> {
  if (opts.models) return new Set(opts.models.map((m) => m.id));
  const ids = new Set(devModels(opts.userHome, {
    installedAcp: ACP_VENDORS, apiVendors: ['deepseek', 'kimi'],
    ...(opts.codexEnabled !== undefined ? { codexEnabled: opts.codexEnabled } : {}),
    ...(opts.codexModel !== undefined ? { codexModel: opts.codexModel } : {}),
  }).map((m) => m.id));
  if (opts.codexEnabled !== false) {
    ids.add('codex:default');
    for (const raw of opts.codexModels ?? []) {
      const m = typeof raw === 'string' ? raw.trim() : '';
      if (m) ids.add(m.startsWith('codex:') ? m : `codex:${m}`);
    }
  }
  return ids;
}

export function seedDevProjects(_nowIso = new Date().toISOString()): DevStudioProject[] { return []; }

export function deriveProjectId(name: string): { id: string; derivedFromAscii: boolean } {
  const ascii = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  return ascii.length >= 2 && PROJECT_ID_RE.test(ascii)
    ? { id: ascii, derivedFromAscii: true }
    : { id: `p-${crypto.randomBytes(3).toString('hex')}`, derivedFromAscii: false };
}

export function firstLineOf(text: string): string {
  for (const line of text.split(/\r?\n/)) { const t = oneLine(line); if (t) return t; }
  return '';
}

export function defaultProjectSessionTitle(project: Pick<DevStudioProject, 'name'>, prompt: string): string {
  const first = firstLineOf(prompt);
  return (first ? `${project.name} · ${first}` : project.name).slice(0, 72);
}

export function resolveProjectRepo(project: Pick<DevStudioProject, 'repos'>, rawRepo: string): string | null {
  const q = rawRepo.trim();
  if (!q) return null;
  const normQ = normalizeRepoPath(q);
  for (const r of project.repos) if (r === q || normalizeRepoPath(r) === normQ) return r;
  if (!q.includes('/') && !q.includes('\\')) {
    const matches = project.repos.filter((r) => path.basename(r) === q);
    if (matches.length === 1) return matches[0]!;
  }
  return null;
}

export function normalizeProjectInput(
  input: Partial<DevStudioProject> & { id?: string },
  opts: { existing?: DevStudioProject; existingIds?: ReadonlySet<string>; createOnly?: boolean; knownModels: ReadonlySet<string>; defaultHost?: string; nowIso?: string },
): { project: DevStudioProject; created: boolean } {
  const nowIso = opts.nowIso ?? new Date().toISOString();
  const existing = opts.existing;
  const rawName = input.name !== undefined ? oneLine(String(input.name)) : existing?.name ?? '';
  if (!rawName || rawName.length > 80) throw badInput('invalid_input', '프로젝트 이름을 1~80자로 적어 주세요.');

  let id: string;
  if (typeof input.id === 'string' && input.id.trim()) {
    id = input.id.trim().toLowerCase();
    if (!PROJECT_ID_RE.test(id)) throw badInput('invalid_id', '프로젝트 ID는 영문 소문자, 숫자, 하이픈(-)으로 2~40자여야 해요.');
    if (opts.createOnly && (existing || opts.existingIds?.has(id))) throw badInput('duplicate_id', `이미 같은 ID의 프로젝트가 있어요: ${id}`, 409);
  } else if (existing) {
    id = existing.id;
  } else {
    const derived = deriveProjectId(rawName);
    id = derived.id;
    if (opts.existingIds?.has(id)) {
      if (derived.derivedFromAscii) throw badInput('duplicate_id', `이미 같은 ID의 프로젝트가 있어요: ${id}`, 409);
      id = `p-${crypto.randomBytes(4).toString('hex')}`;
    }
  }

  let aliases: string[] | undefined = existing?.aliases;
  if (input.aliases !== undefined) {
    if (!Array.isArray(input.aliases)) throw badInput('invalid_input', '별칭(aliases)은 문자열 배열이어야 해요.');
    const cleaned = cleanAliases(input.aliases);
    aliases = cleaned.length ? cleaned : undefined;
  }

  const host = (typeof input.host === 'string' && input.host.trim()) || existing?.host || opts.defaultHost || 'local';
  if (!HOST_ID_RE.test(host)) throw badInput('invalid_host', '호스트 ID 형식이 올바르지 않아요.');

  let folder: string | undefined = existing?.folder;
  if (input.folder !== undefined) {
    const f = typeof input.folder === 'string' ? input.folder.trim() : '';
    if (!f) folder = undefined;
    else if (!isValidProjectPath(f)) throw badInput('invalid_repo', `허용되지 않는 프로젝트 폴더 경로예요: ${f}`);
    else folder = normalizeRepoPath(f);
  }

  let repos: string[];
  if (input.repos !== undefined) {
    if (!Array.isArray(input.repos)) throw badInput('invalid_repo', '저장소 목록(repos)은 경로 배열이어야 해요.');
    repos = normalizeRepoList(input.repos, true);
  } else {
    repos = existing ? [...existing.repos] : [];
  }
  if (!repos.length) throw badInput('invalid_repo', '프로젝트에는 저장소 경로가 하나 이상 필요해요.');

  let primaryRepo: string;
  if (input.primaryRepo !== undefined) {
    const rawPrimary = typeof input.primaryRepo === 'string' ? input.primaryRepo.trim() : '';
    const normPrimary = normalizeRepoPath(rawPrimary);
    if (!rawPrimary || !repos.includes(normPrimary)) throw badInput('invalid_repo', '대표 저장소(primaryRepo)는 프로젝트 저장소 목록(repos)에 포함돼야 해요.');
    primaryRepo = normPrimary;
  } else {
    primaryRepo = existing?.primaryRepo && repos.includes(existing.primaryRepo) ? existing.primaryRepo : repos[0]!;
  }

  const knownOptions: DevModelOption[] = [...opts.knownModels].map((mid) => ({ ...resolveDevModel(mid), id: mid }));
  const baseRoles: DevProjectRoles = existing?.roles ?? (knownOptions.length ? recommendOrchestrationRoles(knownOptions) : {
    coordinator: DEFAULT_PROJECT_ROLES.coordinator, ui: [...DEFAULT_PROJECT_ROLES.ui],
    backend: [...DEFAULT_PROJECT_ROLES.backend], review: [...DEFAULT_PROJECT_ROLES.review],
  });
  const rawRoles = input.roles;
  if (rawRoles !== undefined && (!rawRoles || typeof rawRoles !== 'object' || Array.isArray(rawRoles))) {
    throw badInput('invalid_input', '역할별 모델 설정(roles) 형식이 올바르지 않아요.');
  }
  const checkModel = (idVal: unknown, field: string): string => {
    const m = typeof idVal === 'string' ? idVal.trim() : '';
    if (!m || !opts.knownModels.has(m)) throw badInput('invalid_model', `알 수 없는 모델이에요(${field}): ${m || '(비어 있음)'}`);
    return m;
  };
  const checkModelList = (val: unknown, fallback: readonly string[], field: string): string[] => {
    if (val === undefined) return [...fallback];
    if (!Array.isArray(val)) throw badInput('invalid_model', `${field} 모델 목록은 배열이어야 해요.`);
    const out: string[] = [];
    for (const item of val) {
      const m = checkModel(item, field);
      if (!out.includes(m)) out.push(m);
      if (out.length >= MAX_ROLE_MODELS) break;
    }
    return out;
  };

  const coordinator = checkModel(rawRoles?.coordinator ?? baseRoles.coordinator, 'coordinator');
  if (!isCoordinatorCapableModel(coordinator)) {
    throw badInput('invalid_coordinator', '이 모델은 하위 세션을 지휘할 수 없어요. Claude, Codex, OpenCode 모델 중 하나를 지휘자로 골라 주세요.');
  }
  const ui = checkModelList(rawRoles?.ui, baseRoles.ui, 'ui');
  const backend = checkModelList(rawRoles?.backend, baseRoles.backend, 'backend');
  const review = checkModelList(rawRoles?.review, baseRoles.review, 'review');
  const other = rawRoles?.other !== undefined ? checkModelList(rawRoles.other, [], 'other') : (baseRoles.other ? [...baseRoles.other] : undefined);
  for (const m of [...ui, ...backend, ...review, ...(other ?? [])]) {
    if (!opts.knownModels.has(m)) throw badInput('invalid_model', `알 수 없는 모델이에요: ${m}`);
  }
  const roles: DevProjectRoles = { coordinator, ui, backend, review, ...(other?.length ? { other } : {}) };

  const orchestrationRaw = input.orchestration !== undefined ? input.orchestration : (existing?.orchestration ?? 'visible');
  if (orchestrationRaw !== 'visible' && orchestrationRaw !== 'background' && orchestrationRaw !== 'off') {
    throw badInput('invalid_input', '오케스트레이션 모드는 visible, background, off 중 하나여야 해요.');
  }
  const worktree = typeof input.worktree === 'boolean' ? input.worktree : (existing?.worktree ?? true);

  let testCommand: string | undefined = existing?.testCommand;
  if (input.testCommand !== undefined) {
    const rawCmd = typeof input.testCommand === 'string' ? input.testCommand.trim() : '';
    if (!rawCmd) testCommand = undefined;
    else if (!parseTestCommand(rawCmd)) throw badInput('invalid_input', '테스트 명령은 pnpm / npm / swift / cargo 같은 테스트 도구로 시작하고 영문·숫자와 . _ : / = @ + , - 만 쓸 수 있어요(셸 기호, git·gh·push는 안 돼요).');
    else testCommand = rawCmd;
  }

  let notes: string | undefined = existing?.notes;
  if (input.notes !== undefined) {
    if (typeof input.notes !== 'string') throw badInput('invalid_input', '프로젝트 메모는 문자열이어야 해요.');
    const trimmed = input.notes.trim();
    if (!trimmed) notes = undefined;
    else if (trimmed.length > MAX_NOTES_CHARS) throw badInput('invalid_input', `프로젝트 메모는 ${MAX_NOTES_CHARS}자 이하로 적어 주세요.`);
    else notes = trimmed;
  }

  let botProjectId: string | undefined = existing?.botProjectId;
  if (input.botProjectId !== undefined) {
    const b = typeof input.botProjectId === 'string' ? input.botProjectId.trim().toLowerCase() : '';
    if (!b) botProjectId = undefined;
    else if (!PROJECT_ID_RE.test(b)) throw badInput('invalid_input', '연결할 봇 프로젝트 ID 형식이 올바르지 않아요.');
    else botProjectId = b;
  }

  let ghUser: string | undefined = existing?.ghUser;
  if (input.ghUser !== undefined) {
    const g = typeof input.ghUser === 'string' ? input.ghUser.trim() : '';
    if (!g) ghUser = undefined;
    else if (!GH_USER_RE.test(g)) throw badInput('invalid_input', 'gh 계정 이름은 영문·숫자·하이픈으로 39자 이하여야 해요.');
    else ghUser = g;
  }

  return {
    project: {
      id, name: rawName, ...(aliases?.length ? { aliases } : {}), host, ...(folder ? { folder } : {}),
      repos, primaryRepo, roles, orchestration: orchestrationRaw, worktree,
      ...(testCommand ? { testCommand } : {}), ...(notes ? { notes } : {}),
      ...(botProjectId ? { botProjectId } : {}), ...(ghUser ? { ghUser } : {}),
      ...(existing?.mainSessionId && existing.host === host ? { mainSessionId: existing.mainSessionId } : {}),
      createdAt: existing?.createdAt ?? nowIso, updatedAt: nowIso,
    },
    created: !existing,
  };
}

function parseDevProjectsJsonWithMeta(text: string): { projects: DevStudioProject[]; skipped: number } {
  const parsed = JSON.parse(text) as { version?: unknown; projects?: unknown };
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.projects) ? parsed.projects : null;
  if (!list) throw new Error('projects.json: projects 배열이 없어요.');
  const seen = new Set<string>();
  const seenMain = new Set<string>();
  const out: DevStudioProject[] = [];
  let skipped = 0;

  for (const item of list) {
    if (out.length >= MAX_PROJECTS || !item || typeof item !== 'object' || Array.isArray(item)) { skipped += 1; continue; }
    const p = item as Partial<DevStudioProject>;
    if (typeof p.id !== 'string' || !PROJECT_ID_RE.test(p.id)) { skipped += 1; continue; }
    if (seen.has(p.id)) throw new Error(`projects.json: 같은 id가 두 번 있어요 (${p.id})`);
    seen.add(p.id);
    const name = typeof p.name === 'string' ? oneLine(p.name).slice(0, 80) : '';
    const repos = Array.isArray(p.repos) ? normalizeRepoList(p.repos, false) : [];
    if (!name || !repos.length) { skipped += 1; continue; }
    const rawPrimary = typeof p.primaryRepo === 'string' ? normalizeRepoPath(p.primaryRepo) : '';
    const rolesRaw = (p.roles && typeof p.roles === 'object' && !Array.isArray(p.roles) ? p.roles : {}) as Partial<DevProjectRoles>;
    const otherRoles = Array.isArray(rolesRaw.other) ? cleanModelList(rolesRaw.other, []) : [];
    const aliases = Array.isArray(p.aliases) ? cleanAliases(p.aliases) : [];
    const rawFolder = typeof p.folder === 'string' ? p.folder.trim() : '';
    const rawTestCmd = typeof p.testCommand === 'string' ? p.testCommand.trim() : '';
    const host = typeof p.host === 'string' && HOST_ID_RE.test(p.host) ? p.host : 'local';
    const rawMain = typeof p.mainSessionId === 'string' ? p.mainSessionId.trim() : '';
    const bareMain = rawMain.startsWith(`${host}/`) && rawMain.length > host.length + 1 ? rawMain.slice(host.length + 1) : rawMain;
    const mainDedupKey = rawMain ? `${host}\0${bareMain}` : '';
    const mainSessionId = rawMain && isValidMainSessionId(rawMain) && !seenMain.has(mainDedupKey) ? (seenMain.add(mainDedupKey), rawMain) : undefined;
    const nowIso = new Date().toISOString();
    out.push({
      id: p.id, name, ...(aliases.length ? { aliases } : {}), host,
      ...(isValidProjectPath(rawFolder) ? { folder: normalizeRepoPath(rawFolder) } : {}),
      repos, primaryRepo: rawPrimary && repos.includes(rawPrimary) ? rawPrimary : repos[0]!,
      roles: {
        coordinator: typeof rolesRaw.coordinator === 'string' && rolesRaw.coordinator.trim() ? rolesRaw.coordinator.trim() : DEFAULT_PROJECT_ROLES.coordinator,
        ui: cleanModelList(rolesRaw.ui, DEFAULT_PROJECT_ROLES.ui),
        backend: cleanModelList(rolesRaw.backend, DEFAULT_PROJECT_ROLES.backend),
        review: cleanModelList(rolesRaw.review, DEFAULT_PROJECT_ROLES.review),
        ...(otherRoles.length ? { other: otherRoles } : {}),
      },
      orchestration: p.orchestration === 'visible' || p.orchestration === 'background' || p.orchestration === 'off' ? p.orchestration : 'visible',
      worktree: typeof p.worktree === 'boolean' ? p.worktree : true,
      ...(rawTestCmd && parseTestCommand(rawTestCmd) ? { testCommand: rawTestCmd } : {}),
      ...(typeof p.notes === 'string' && p.notes.trim() ? { notes: p.notes.trim().slice(0, MAX_NOTES_CHARS) } : {}),
      ...(typeof p.botProjectId === 'string' && PROJECT_ID_RE.test(p.botProjectId) ? { botProjectId: p.botProjectId } : {}),
      ...(typeof p.ghUser === 'string' && GH_USER_RE.test(p.ghUser.trim()) ? { ghUser: p.ghUser.trim() } : {}),
      ...(mainSessionId ? { mainSessionId } : {}),
      createdAt: typeof p.createdAt === 'string' ? p.createdAt : nowIso,
      updatedAt: typeof p.updatedAt === 'string' ? p.updatedAt : nowIso,
    });
  }
  return { projects: out, skipped };
}

export function parseDevProjectsJson(text: string): DevStudioProject[] {
  return parseDevProjectsJsonWithMeta(text).projects;
}

interface DevProjectCache { statKey: string; contentHash: string; projects: DevStudioProject[]; skipped: number; rawText: string; }
const cloneProjects = (projects: readonly DevStudioProject[]): DevStudioProject[] => structuredClone(projects) as DevStudioProject[];
const hashText = (text: string): string => crypto.createHash('sha256').update(text).digest('hex');

export class DevProjectStore {
  private chain: Promise<unknown> = Promise.resolve();
  private readonly seedIfMissing: boolean;
  private _revision = 0;
  private cache?: DevProjectCache;
  private lastProjects?: DevStudioProject[];
  private lastContentHash?: string;

  constructor(readonly file: string, private readonly opts: { seedIfMissing?: boolean; now?: () => Date } = {}) {
    this.seedIfMissing = opts.seedIfMissing ?? false;
  }

  get revision(): number { return this._revision; }
  cachedProjects(): readonly DevStudioProject[] | undefined { return this.lastProjects; }
  private nowIso(): string { return (this.opts.now?.() ?? new Date()).toISOString(); }

  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn);
    this.chain = run.catch(() => undefined);
    return run;
  }

  private async statKeyOfFile(): Promise<string | null> {
    try {
      const st = await fs.stat(this.file, { bigint: true });
      return `${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }

  private async writeAtomic(projects: DevStudioProject[]): Promise<void> {
    const rawText = JSON.stringify({ version: 1, projects }, null, 2);
    await writeJsonAtomic(this.file, null, { raw: rawText, unlinkOnError: true });
    this._revision += 1;
    const contentHash = hashText(rawText);
    this.lastContentHash = contentHash;
    const cloned = cloneProjects(projects);
    this.lastProjects = cloned;
    const statKey = await this.statKeyOfFile().catch(() => null);
    this.cache = statKey ? { statKey, contentHash, projects: cloned, skipped: 0, rawText } : undefined;
  }

  private async backupAndWrite(next: DevStudioProject[], skipped: number, rawText?: string): Promise<void> {
    if (skipped > 0 && rawText !== undefined) {
      const bak = `${this.file}.bak`;
      try {
        await writeJsonAtomic(bak, null, { raw: rawText, unlinkOnError: true });
        console.error(`[dev-studio] projects.json had ${skipped} skipped entr${skipped === 1 ? 'y' : 'ies'}; backed up raw file to ${bak} before write`);
      } catch (e) {
        console.error('[dev-studio] failed to write projects.json.bak:', e);
      }
    }
    await this.writeAtomic(next);
  }

  private async handleMissingUnlocked(): Promise<{ projects: DevStudioProject[]; skipped: number; rawText?: string }> {
    this.cache = undefined;
    if (!this.seedIfMissing) {
      if (this.lastContentHash !== undefined && this.lastContentHash !== '') this._revision += 1;
      this.lastContentHash = '';
      this.lastProjects = [];
      return { projects: [], skipped: 0 };
    }
    const seeded = seedDevProjects(this.nowIso());
    await this.writeAtomic(seeded);
    return { projects: cloneProjects(seeded), skipped: 0 };
  }

  private async readWithMetaUnlocked(): Promise<{ projects: DevStudioProject[]; skipped: number; rawText?: string }> {
    const beforeStat = await this.statKeyOfFile();
    if (beforeStat === null) return this.handleMissingUnlocked();
    if (this.cache && this.cache.statKey === beforeStat) {
      return { projects: cloneProjects(this.cache.projects), skipped: this.cache.skipped, rawText: this.cache.rawText };
    }
    let text: string;
    try { text = await fs.readFile(this.file, 'utf8'); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return this.handleMissingUnlocked();
      throw e;
    }
    try {
      const { projects, skipped } = parseDevProjectsJsonWithMeta(text);
      const contentHash = hashText(text);
      if (this.lastContentHash !== undefined && this.lastContentHash !== contentHash) this._revision += 1;
      this.lastContentHash = contentHash;
      const cloned = cloneProjects(projects);
      this.lastProjects = cloned;
      const afterStat = await this.statKeyOfFile().catch(() => null);
      this.cache = afterStat && afterStat === beforeStat ? { statKey: afterStat, contentHash, projects: cloned, skipped, rawText: text } : undefined;
      return { projects, skipped, rawText: text };
    } catch (e) {
      this.cache = undefined;
      this.lastProjects = undefined;
      throw Object.assign(badInput('projects_corrupt', 'projects.json 형식이 깨져 있어요. 파일을 확인해 주세요.', 500), { cause: e });
    }
  }

  private async checkFastCache(): Promise<DevProjectCache | undefined> {
    const cached = this.cache;
    if (!cached) return undefined;
    const statKey = await this.statKeyOfFile().catch(() => undefined);
    return statKey && statKey === cached.statKey ? cached : undefined;
  }

  async read(): Promise<DevStudioProject[]> {
    const hit = await this.checkFastCache();
    if (hit) return cloneProjects(hit.projects);
    return this.serialize(async () => (await this.readWithMetaUnlocked()).projects);
  }

  async peekRevision(): Promise<number> {
    if (await this.checkFastCache()) return this._revision;
    return (await this.snapshot()).revision;
  }

  snapshot(): Promise<{ projects: DevStudioProject[]; revision: number }> {
    return this.serialize(async () => ({ projects: (await this.readWithMetaUnlocked()).projects, revision: this._revision }));
  }

  async get(id: string): Promise<DevStudioProject | undefined> {
    return (await this.read()).find((p) => p.id === id);
  }

  save(
    input: Partial<DevStudioProject> & { id?: string },
    opts: {
      createOnly?: boolean; expectExisting?: boolean; expectedProjectJson?: string | null;
      knownModels?: ReadonlySet<string>; defaultHost?: string; userHome?: string;
      codexEnabled?: boolean; codexModel?: string | null; codexModels?: readonly (string | null | undefined)[];
    } = {},
  ): Promise<{ project: DevStudioProject; created: boolean }> {
    return this.serialize(async () => {
      const { projects: list, skipped, rawText } = await this.readWithMetaUnlocked();
      const trimmedId = typeof input.id === 'string' ? input.id.trim().toLowerCase() : '';
      const existing = trimmedId ? list.find((p) => p.id === trimmedId) : undefined;
      if (opts.expectExisting && !existing) throw badInput('not_found', '프로젝트를 찾지 못했어요.', 404);
      if (opts.expectedProjectJson !== undefined) {
        const actualJson = existing ? JSON.stringify(existing) : null;
        if (actualJson !== opts.expectedProjectJson && !(opts.createOnly && existing)) {
          throw badInput('conflict', '프로젝트가 방금 다른 요청으로 변경됐어요. 다시 시도해 주세요.', 409);
        }
      }
      if (!existing && list.length >= MAX_PROJECTS) throw badInput('too_many', `프로젝트는 최대 ${MAX_PROJECTS}개까지 등록할 수 있어요.`);
      const knownModels = opts.knownModels ?? allowedDevProjectModels({
        ...(opts.userHome ? { userHome: opts.userHome } : {}),
        ...(opts.codexEnabled !== undefined ? { codexEnabled: opts.codexEnabled } : {}),
        ...(opts.codexModel !== undefined ? { codexModel: opts.codexModel } : {}),
        ...(opts.codexModels ? { codexModels: opts.codexModels } : {}),
      });
      const res = normalizeProjectInput(input, {
        ...(existing ? { existing } : {}), existingIds: new Set(list.map((p) => p.id)),
        ...(opts.createOnly ? { createOnly: true } : {}), knownModels,
        ...(opts.defaultHost ? { defaultHost: opts.defaultHost } : {}), nowIso: this.nowIso(),
      });
      const next = existing ? list.map((p) => (p.id === res.project.id ? res.project : p)) : [...list, res.project];
      await this.backupAndWrite(next, skipped, rawText);
      return res;
    });
  }

  setMainSession(
    projectId: string, sessionId: string | null, opts?: { aliases?: readonly string[]; expectedHost?: string },
  ): Promise<{ project: DevStudioProject; previousMainSessionId?: string; clearedFromProjectIds: string[] }> {
    return this.serialize(async () => {
      const { projects: list, skipped, rawText } = await this.readWithMetaUnlocked();
      const target = list.find((p) => p.id === projectId);
      if (!target) throw badInput('project_not_found', `프로젝트를 찾지 못했어요: ${projectId}`, 404);
      if (opts?.expectedHost && target.host !== opts.expectedHost) {
        throw badInput('host_mismatch', `이 프로젝트는 ${target.host} 호스트에 있어요. 같은 맥의 세션을 골라 주세요.`);
      }
      const cleanSid = sessionId ? sessionId.trim() : null;
      if (cleanSid && !isValidMainSessionId(cleanSid)) throw badInput('invalid_input', '세션 ID 형식이 올바르지 않아요.');
      const matchSet = cleanSid ? new Set([cleanSid, ...(opts?.aliases ?? []).map((a) => a.trim()).filter(Boolean)]) : null;
      const nowIso = this.nowIso();
      const clearedFromProjectIds: string[] = [];
      let changed = false;
      let updatedTarget: DevStudioProject = target;
      const next = list.map((p) => {
        if (p.id === projectId) {
          if (cleanSid ? p.mainSessionId === cleanSid : p.mainSessionId === undefined) return (updatedTarget = p);
          changed = true;
          if (cleanSid) return (updatedTarget = { ...p, mainSessionId: cleanSid, updatedAt: nowIso });
          const { mainSessionId: _drop, ...rest } = p;
          return (updatedTarget = { ...rest, updatedAt: nowIso });
        }
        if (matchSet && p.mainSessionId && (!target.host || !p.host || p.host === target.host) && matchSet.has(p.mainSessionId)) {
          changed = true;
          clearedFromProjectIds.push(p.id);
          const { mainSessionId: _drop, ...rest } = p;
          return { ...rest, updatedAt: nowIso };
        }
        return p;
      });
      if (changed) await this.backupAndWrite(next, skipped, rawText);
      return { project: updatedTarget, ...(target.mainSessionId ? { previousMainSessionId: target.mainSessionId } : {}), clearedFromProjectIds };
    });
  }

  clearMainSessionFor(sessionIds: readonly string[], keepProjectId?: string | null, opts?: { host?: string }): Promise<string[]> {
    const targets = new Set(sessionIds.map((s) => s.trim()).filter(Boolean));
    if (!targets.size) return Promise.resolve([]);
    const hostFilter = opts?.host?.trim() || undefined;
    return this.serialize(async () => {
      const { projects: list, skipped, rawText } = await this.readWithMetaUnlocked();
      const nowIso = this.nowIso();
      const clearedIds = new Set<string>();
      const next = list.map((p) => {
        if ((keepProjectId && p.id === keepProjectId) || (hostFilter && p.host && p.host !== hostFilter) || !p.mainSessionId || !targets.has(p.mainSessionId)) return p;
        clearedIds.add(p.mainSessionId);
        const { mainSessionId: _drop, ...rest } = p;
        return { ...rest, updatedAt: nowIso };
      });
      if (!clearedIds.size) return [];
      await this.backupAndWrite(next, skipped, rawText);
      return [...clearedIds];
    });
  }

  delete(id: string): Promise<boolean> {
    return this.serialize(async () => {
      const { projects: list, skipped, rawText } = await this.readWithMetaUnlocked();
      const next = list.filter((p) => p.id !== id);
      if (next.length === list.length) return false;
      await this.backupAndWrite(next, skipped, rawText);
      return true;
    });
  }

  replaceAll(projects: DevStudioProject[]): Promise<number> {
    return this.serialize(async () => {
      let clean: DevStudioProject[];
      try { clean = parseDevProjectsJson(JSON.stringify({ version: 1, projects })); }
      catch (e) { throw Object.assign(badInput('invalid_input', '동기화할 프로젝트 목록 형식이 올바르지 않아요.', 400), { cause: e }); }
      await this.writeAtomic(clean);
      return clean.length;
    });
  }
}

function formatModelEntry(modelId: string): string {
  const m = resolveDevModel(modelId);
  const fam = modelFamily(m.id);
  return `${m.id} (${FAMILY_KO[fam] ?? fam}/${fam})`;
}

export function projectCoordinatorBlock(project: DevStudioProject, opts: { isMain?: boolean } = {}): string {
  const uiPrimary = project.roles.ui[0] ?? project.roles.coordinator;
  const backendPrimary = project.roles.backend[0] ?? project.roles.coordinator;
  const safeTestCmd = project.testCommand?.trim();
  return [
    `## 프로젝트 오케스트레이션 지침 — ${project.name} (${project.id})`,
    ...(opts.isMain ? [`- 이 세션은 ${project.name}의 메인 세션이다. 오너의 지시를 받아 프로젝트 전반을 지휘하고 하위 워커 세션으로 오케스트레이션한다.`] : []),
    `- 호스트: ${project.host}`,
    `- 오케스트레이션 모드: ${project.orchestration === 'background' ? '백그라운드(background — 하위 세션은 접힌 상태로 실행)' : '표시(visible — 하위 세션이 중첩 표시됨)'}`,
    `- 작업트리 기본값: ${project.worktree ? '사용 (worktree: true)' : '미사용 (worktree: false)'}`,
    '- 프로젝트 저장소:',
    ...project.repos.map((r) => `  - ${r}${r === project.primaryRepo ? ' (대표)' : ''}`),
    ...(safeTestCmd && parseTestCommand(safeTestCmd) ? [`- 테스트 명령: ${maskSecrets(oneLine(safeTestCmd))}`] : []),
    ...(project.notes?.trim() ? ['- 프로젝트 메모:', ...maskSecrets(project.notes.trim()).split('\n').map((l) => `  ${l}`)] : []),
    '',
    '### 역할별 모델 배정표',
    `- 지휘자(coordinator): ${formatModelEntry(project.roles.coordinator)}`,
    `- 화면/UI(ui): ${(project.roles.ui.length ? project.roles.ui : [project.roles.coordinator]).map(formatModelEntry).join(', ')}`,
    `- 백엔드/API/DB/스크립트(backend): ${(project.roles.backend.length ? project.roles.backend : [project.roles.coordinator]).map(formatModelEntry).join(', ')}`,
    `- 교차 검토(review): ${project.roles.review.length ? project.roles.review.map(formatModelEntry).join(', ') : '(미지정)'}`,
    ...(project.roles.other?.length ? [`- 기타(other): ${project.roles.other.map(formatModelEntry).join(', ')}`] : []),
    '',
    '### 오케스트레이션 규칙',
    '1. 오너 지시는 피처 단위로 나눠 `orchestrate_plan` MCP 도구로 실행한다. 각 작업에 짧은 kebab-case `feature` 키(예: `auto-archive`)를 부여해 피처당 하위 세션 1개·PR 1개를 유지한다(같은 `feature`의 비아카이브 세션이 있으면 새 세션 대신 해당 세션으로 후속 메시지가 전달된다).',
    `2. 각 작업의 \`ai\` 모델은 역할에 맞춰 배정한다: 화면/UI 작업은 \`${uiPrimary}\`(ui[0]), 백엔드/API/DB/스크립트 작업은 \`${backendPrimary}\`(backend[0])을 쓰되 병렬 백엔드 작업이 여러 개면 backend 목록(${project.roles.backend.join(', ') || backendPrimary})에 고르게 분산한다.`,
    '3. 모든 구현 작업 뒤에는 해당 구현 작업에 의존(`deps`)하는 교차 검토(review) 작업을 반드시 추가한다(`role: "review"`, 같은 `feature` 부여). 검토 모델은 review 목록에서 구현 모델과 다른 회사(model family) 모델을 고른다(구현자와 같은 회사 모델 금지). 피처당 열린 리뷰어 세션은 최대 1개만 유지한다.',
    '4. 하위 세션은 PR 오픈까지만 진행하며 절대 머지하거나 배포하지 않는다. 같은 피처에 PR이 둘 이상 겹치면 `worker_status`로 확인한 뒤 한 하위 세션이 다른 브랜치를 자기 브랜치로 병합하고 중복 PR을 닫게 지시한다.',
    '5. 교차 검토 통과와 전체 테스트 검증이 끝난 통합 결과의 최종 머지·배포는 메인 세션이 수행한다.',
    '6. 여러 저장소가 있는 프로젝트에서는 작업의 `repo` 필드로 대상 저장소 경로를 지정할 수 있다(생략 시 현재 저장소, `worktree`는 프로젝트 기본값 적용).',
    '7. 단순 질문이나 파일 1개 수준의 작은 확인·수정은 하위 세션을 띄우지 않고 직접 답하거나 처리해도 된다.',
    '8. `orchestrate_plan`을 호출한 뒤에는 이번 턴을 마치고 기다린다. 모든 하위 작업이 끝나면 AX가 집계 결과로 이 세션을 다시 깨워 준다.',
    '9. 집계 결과로 깨어나면 그 실행에서 나온 PR 중 열린 것이 남았는지 반드시 확인한다(`gh pr list --state open` + 각 작업 결과의 PR 주소). 열린 PR이 하나라도 있으면 턴을 끝내지 말고 교차 검토 PASS·전체 테스트 확인 → 지적은 만든 하위 세션에 돌려 고치게 하고 → 병합 → 프로젝트 출시 흐름대로 배포·확인까지 이어간다. 끝낼 수 없는 PR은 이유와 선택지를 담아 `ask_owner` 질문 카드로 오너에게 남긴 뒤에만 턴을 끝낸다.',
    '10. 병합과 배포를 마친 뒤에는 `cleanup_children`을 호출해 끝난 하위 세션을 정리한다(먼저 `dryRun: true`로 확인해도 된다).',
    '11. PR의 CI 완료를 기다리며 턴을 마칠 때는 반드시 `wait_for_ci` MCP 도구를 호출해 PR 번호/URL을 등록한 뒤 턴을 끝낸다(체크가 끝나면 AX가 이 세션을 자동으로 깨워 준다).',
    '12. 자율 QA: 웹/프론트엔드 변경은 `aside` CLI(설치된 경우) 또는 내장 `browser_qa` / `browser_show`(오른쪽 브라우저 패널)로 렌더링과 스크린샷을 확인하고, iOS/SwiftUI 변경은 `sim_boot`, `xcodebuild test`, `sim_screenshot`으로 시뮬레이터에서 시각적으로 검증한 뒤 완료 보고한다.',
  ].join('\n');
}
