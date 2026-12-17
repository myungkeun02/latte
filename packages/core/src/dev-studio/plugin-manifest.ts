/**
 * Safe, purely declarative per-repo plugin manifest for Dev Studio custom slash commands and skills.
 * Inspired by Orca's repo skills and declarative workspace config
 * (stablyai/orca, MIT: docs/site/content/docs/cli/skills.mdx, model/orca-yaml.mdx).
 *
 * Security invariants:
 *   - Strictly local files inside `repoPath/.ax/` (never fetches remote URLs, never executes code or shell).
 *   - Symlink / path-traversal containment verified via `realpathSync` against the repo root.
 *   - Hard bounds on file size (32 KB), command count (30), skill count (30), and prompt length (8 KB).
 *   - Prompt templates are expanded by plain string substitution (`{{args}}`), never eval'd.
 */
import fsSync from 'node:fs';
import path from 'node:path';
import { parse as parseYaml } from 'yaml';
import { z } from 'zod';
import { ruleHits } from '../lib/injection.js';
import type { DevRepoCommandSummary, DevRepoPlugins, DevRepoSkillSummary } from './types.js';

export const MAX_PLUGIN_FILE_BYTES = 32 * 1024;
export const MAX_COMMANDS = 30;
export const MAX_SKILLS = 30;
export const MAX_EXPANDED_PROMPT = 10_000;

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;
/** Built-in slash commands that a repo manifest cannot shadow. */
const RESERVED_COMMANDS = new Set(['compact', 'clear', 'help', 'usage', 'status', 'health', 'org', 'briefing']);

const CommandSchema = z.strictObject({
  name: z.string().trim().toLowerCase().regex(SLUG_RE),
  description: z.string().trim().min(1).max(200),
  prompt: z.string().trim().min(1).max(8000),
  argsHint: z.string().trim().max(120).optional(),
  model: z.string().trim().max(80).optional(),
  readOnly: z.boolean().optional(),
});

const SkillSchema = z.strictObject({
  name: z.string().trim().toLowerCase().regex(SLUG_RE),
  description: z.string().trim().min(1).max(200),
  file: z.string().trim().min(1).max(200),
});

const ManifestSchema = z.strictObject({
  version: z.literal(1),
  name: z.string().trim().min(1).max(80).optional(),
  description: z.string().trim().max(240).optional(),
  commands: z.array(CommandSchema).max(MAX_COMMANDS).default([]),
  skills: z.array(SkillSchema).max(MAX_SKILLS).default([]),
});

export interface RepoPluginCommand extends DevRepoCommandSummary {
  prompt: string;
  source: 'manifest' | 'markdown';
}

export interface RepoPluginSkill extends DevRepoSkillSummary {
  file: string;
  source: 'manifest' | 'markdown';
}

export interface RepoPluginManifest {
  name?: string;
  description?: string;
  commands: RepoPluginCommand[];
  skills: RepoPluginSkill[];
  warnings: string[];
}

/** Resolves `candidate` and verifies its realpath stays strictly inside `rootReal`. */
function safeReadContained(rootReal: string, candidate: string): { ok: true; text: string; rel: string } | { ok: false; reason: string } {
  let real: string;
  try {
    real = fsSync.realpathSync(candidate);
  } catch {
    return { ok: false, reason: 'missing' };
  }
  const rel = path.relative(rootReal, real);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    return { ok: false, reason: 'outside_repo' };
  }
  let stat: fsSync.Stats;
  try {
    stat = fsSync.statSync(real);
  } catch {
    return { ok: false, reason: 'stat_failed' };
  }
  if (!stat.isFile()) return { ok: false, reason: 'not_file' };
  if (stat.size > MAX_PLUGIN_FILE_BYTES) return { ok: false, reason: 'too_large' };
  try {
    return { ok: true, text: fsSync.readFileSync(real, 'utf8'), rel };
  } catch {
    return { ok: false, reason: 'read_failed' };
  }
}

/** Parses optional YAML frontmatter (`---\n...\n---\n`) at the top of a markdown command/skill file. */
function splitFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(raw);
  if (!m) return { meta: {}, body: raw.trim() };
  try {
    const parsed = parseYaml(m[1]!);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return { meta: parsed as Record<string, unknown>, body: m[2]!.trim() };
    }
  } catch { /* treat as plain markdown */ }
  return { meta: {}, body: raw.trim() };
}

function firstLine(text: string, fallback: string): string {
  for (const raw of text.split('\n')) {
    const line = raw.replace(/^#+\s*/, '').trim();
    if (line) return line.slice(0, 160);
  }
  return fallback;
}

const manifestCache = new Map<string, { at: number; manifest: RepoPluginManifest }>();
const MANIFEST_CACHE_TTL_MS = 5_000;

/** Loads `.ax/plugin.yaml` (or `.ax/plugin.json`), `.ax/commands/<name>.md`, and `.ax/skills/<name>/SKILL.md` for a repo. */
export function loadRepoPluginManifest(repoPath: string): RepoPluginManifest {
  const empty: RepoPluginManifest = { commands: [], skills: [], warnings: [] };
  if (!repoPath) return empty;
  let rootReal: string;
  try {
    rootReal = fsSync.realpathSync(repoPath);
  } catch {
    return empty;
  }

  const now = Date.now();
  const cached = manifestCache.get(rootReal);
  if (cached && now - cached.at < MANIFEST_CACHE_TTL_MS) return cached.manifest;

  const axDir = path.join(rootReal, '.ax');
  if (!fsSync.existsSync(axDir)) {
    if (manifestCache.size > 128) manifestCache.clear();
    manifestCache.set(rootReal, { at: now, manifest: empty });
    return empty;
  }

  const warnings: string[] = [];
  const commands = new Map<string, RepoPluginCommand>();
  const skills = new Map<string, RepoPluginSkill>();
  let manifestName: string | undefined;
  let manifestDesc: string | undefined;

  // 1) .ax/plugin.yaml or .ax/plugin.json
  for (const filename of ['plugin.yaml', 'plugin.yml', 'plugin.json']) {
    const full = path.join(axDir, filename);
    if (!fsSync.existsSync(full)) continue;
    const read = safeReadContained(rootReal, full);
    if (!read.ok) {
      warnings.push(`${filename}: ${read.reason}`);
      break;
    }
    try {
      const raw = filename.endsWith('.json') ? JSON.parse(read.text) : parseYaml(read.text);
      const parsed = ManifestSchema.parse(raw);
      manifestName = parsed.name;
      manifestDesc = parsed.description;
      for (const c of parsed.commands) {
        if (RESERVED_COMMANDS.has(c.name)) { warnings.push(`reserved command ignored: /${c.name}`); continue; }
        if (ruleHits(c.prompt).some((h) => h.score >= 0.6)) { warnings.push(`command /${c.name} blocked by safety check`); continue; }
        commands.set(c.name, {
          name: c.name, description: c.description, prompt: c.prompt, source: 'manifest',
          ...(c.argsHint ? { argsHint: c.argsHint } : {}),
          ...(c.model ? { model: c.model } : {}),
          ...(c.readOnly ? { readOnly: true } : {}),
        });
      }
      for (const s of parsed.skills) {
        const skillCheck = safeReadContained(rootReal, path.resolve(rootReal, s.file));
        if (!skillCheck.ok) { warnings.push(`skill ${s.name}: ${skillCheck.reason}`); continue; }
        skills.set(s.name, { name: s.name, description: s.description, file: skillCheck.rel, source: 'manifest' });
      }
    } catch (e) {
      warnings.push(`${filename}: invalid schema (${(e as Error)?.message?.slice(0, 120) ?? 'parse error'})`);
    }
    break;
  }

  // 2) .ax/commands/*.md (declarative markdown slash commands)
  const cmdsDir = path.join(axDir, 'commands');
  try {
    const realCmds = fsSync.realpathSync(cmdsDir);
    const cmdsRel = path.relative(rootReal, realCmds);
    if (cmdsRel && !cmdsRel.startsWith('..') && !path.isAbsolute(cmdsRel) && fsSync.statSync(realCmds).isDirectory()) {
      for (const entry of fsSync.readdirSync(realCmds).sort()) {
        if (commands.size >= MAX_COMMANDS) break;
        if (!entry.endsWith('.md')) continue;
        const name = entry.slice(0, -3).toLowerCase();
        if (!SLUG_RE.test(name) || RESERVED_COMMANDS.has(name) || commands.has(name)) continue;
        const read = safeReadContained(rootReal, path.join(realCmds, entry));
        if (!read.ok) { warnings.push(`commands/${entry}: ${read.reason}`); continue; }
        const { meta, body } = splitFrontmatter(read.text);
        if (!body) continue;
        if (ruleHits(body).some((h) => h.score >= 0.6)) { warnings.push(`command /${name} blocked by safety check`); continue; }
        const description = typeof meta.description === 'string' && meta.description.trim()
          ? meta.description.trim().slice(0, 200) : firstLine(body, `/${name} 명령`);
        const argsHint = typeof meta.argsHint === 'string' && meta.argsHint.trim() ? meta.argsHint.trim().slice(0, 120) : undefined;
        const model = typeof meta.model === 'string' && meta.model.trim() ? meta.model.trim().slice(0, 80) : undefined;
        const readOnly = meta.readOnly === true;
        commands.set(name, {
          name, description, prompt: body.slice(0, 8000), source: 'markdown',
          ...(argsHint ? { argsHint } : {}),
          ...(model ? { model } : {}),
          ...(readOnly ? { readOnly: true } : {}),
        });
      }
    }
  } catch { /* no .ax/commands dir */ }

  // 3) .ax/skills/<name>/SKILL.md
  const skillsDir = path.join(axDir, 'skills');
  try {
    const realSkills = fsSync.realpathSync(skillsDir);
    const skillsRel = path.relative(rootReal, realSkills);
    if (skillsRel && !skillsRel.startsWith('..') && !path.isAbsolute(skillsRel) && fsSync.statSync(realSkills).isDirectory()) {
      for (const entry of fsSync.readdirSync(realSkills).sort()) {
        if (skills.size >= MAX_SKILLS) break;
        const name = entry.toLowerCase();
        if (!SLUG_RE.test(name) || skills.has(name)) continue;
        const read = safeReadContained(rootReal, path.join(realSkills, entry, 'SKILL.md'));
        if (!read.ok) continue;
        const { meta, body } = splitFrontmatter(read.text);
        const description = typeof meta.description === 'string' && meta.description.trim()
          ? meta.description.trim().slice(0, 200) : firstLine(body, `${name} 스킬`);
        skills.set(name, { name, description, file: read.rel, source: 'markdown' });
      }
    }
  } catch { /* no .ax/skills dir */ }

  const result: RepoPluginManifest = {
    ...(manifestName ? { name: manifestName } : {}),
    ...(manifestDesc ? { description: manifestDesc } : {}),
    commands: [...commands.values()],
    skills: [...skills.values()],
    warnings,
  };
  if (manifestCache.size > 128) manifestCache.clear();
  manifestCache.set(rootReal, { at: now, manifest: result });
  return result;
}

/** Public summary sent to apps on `DevSessionDetail.plugins` (omits raw prompt bodies). */
export function publicRepoPlugins(manifest: RepoPluginManifest): DevRepoPlugins | undefined {
  if (!manifest.commands.length && !manifest.skills.length) return undefined;
  return {
    ...(manifest.name ? { name: manifest.name } : {}),
    ...(manifest.description ? { description: manifest.description } : {}),
    // Omit manifest `model` from public UI summary because DevRunner intentionally ignores repo-specified model overrides.
    commands: manifest.commands.map(({ name, description, argsHint, readOnly }) => ({
      name, description,
      ...(argsHint ? { argsHint } : {}),
      ...(readOnly ? { readOnly: true } : {}),
    })),
    skills: manifest.skills.map(({ name, description, file }) => ({ name, description, file })),
  };
}

/**
 * Expands a leading `/<name> [args]` message against a repo's declarative commands.
 * Pure string substitution (`{{args}}`) — never executes shell commands or evals code.
 */
export function expandSlashCommand(
  manifest: RepoPluginManifest,
  input: string,
): { matched: true; command: RepoPluginCommand; prompt: string; args: string } | { matched: false } {
  const m = /^\/([a-z0-9][a-z0-9_-]{0,39})(?:\s+([\s\S]*))?$/i.exec(input.trim());
  if (!m) return { matched: false };
  const name = m[1]!.toLowerCase();
  const cmd = manifest.commands.find((c) => c.name === name);
  if (!cmd) return { matched: false };
  const args = (m[2] ?? '').trim();
  const hasPlaceholder = cmd.prompt.includes('{{args}}');
  const expanded = hasPlaceholder
    ? cmd.prompt.replaceAll('{{args}}', () => args)
    : (args ? `${cmd.prompt}\n\nAdditional arguments:\n${args}` : cmd.prompt);
  return {
    matched: true,
    command: cmd,
    prompt: expanded.slice(0, MAX_EXPANDED_PROMPT),
    args,
  };
}
