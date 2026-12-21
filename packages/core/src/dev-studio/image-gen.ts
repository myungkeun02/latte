/**
 * Built-in Nano Banana 3 Image & Logo Generation Engine (`generate_image` MCP tool).
 *
 * Engine resolution order:
 * 1. **Antigravity CLI (`agy`) — Zero API key required**: When `agy` is installed and signed in,
 *    invokes `agy --print` in an isolated headless temp workspace (`AX_HEADLESS_MARKER` + `ax-agy-*`)
 *    so it runs its built-in Nano Banana 3 image generator directly with the user's logged-in account
 *    and never clutters the session list.
 * 2. **Gemini Image REST API (optional fallback)**: When `agy` is not installed (or unavailable) and
 *    a `GEMINI_API_KEY` / settings key is configured, calls Gemini `generateContent` with
 *    `responseModalities: ["IMAGE", "TEXT"]` (`gemini-nano-banana-3` → `gemini-3-pro-image-preview`
 *    → `gemini-2.5-flash-image`).
 *
 * Security invariants:
 * - No shell interpolation (`execFile` argv arrays only).
 * - API keys are sent exclusively via `x-goog-api-key` header (never URL query strings, logs, or replies).
 * - Output paths and optional reference image paths are strictly confined inside the session workspace
 *   or `<axHome>/dev-studio/generated` using canonical `realpath` containment checks.
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveAgyBin } from '../llm/agy.js';
import { AX_AGY_WORKDIR_PREFIX, AX_HEADLESS_MARKER } from './headless.js';

const execFileAsync = promisify(execFile);

export const DEFAULT_IMAGE_MODEL = 'gemini-nano-banana-3';
export const DEFAULT_AGY_IMAGE_DRIVER_MODEL = 'gemini-4-neon-low';
export const FALLBACK_IMAGE_MODELS: readonly string[] = [
  'gemini-nano-banana-3',
  'gemini-3-pro-image-preview',
  'gemini-2.5-flash-image',
];

export const VALID_ASPECT_RATIOS = new Set(['1:1', '16:9', '9:16', '4:3', '3:4']);
export const VALID_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);
const SAFE_MODEL_RE = /^[a-zA-Z0-9._-]{2,80}$/;
const MAX_PROMPT_CHARS = 4_000;
const MAX_REFERENCE_IMAGES = 4;
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
const MAX_GENERATED_BYTES = 25 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 120_000;

export type ImageGenEngine = 'agy' | 'api';

export type ImageGenExec = (
  bin: string,
  args: string[],
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface ImageGenInput {
  prompt: string;
  aspectRatio?: string;
  outputPath?: string;
  referenceImagePaths?: string[];
  model?: string;
  /** Optional engine override: `'auto'` (default: `agy` first, then API), `'agy'`, or `'api'`. */
  engine?: 'auto' | ImageGenEngine;
}

export interface ImageGenOptions {
  /** Preferred Gemini API key fallback (e.g. from `~/.ax-devstudio/settings.json`). Not needed when `agy` is installed. */
  apiKey?: string;
  /** Default REST image model (defaults to `AX_IMAGE_MODEL` or `gemini-nano-banana-3`). */
  defaultModel?: string;
  /** Default directory for auto-named outputs (e.g. `<axHome>/dev-studio/generated`). */
  outputDir: string;
  /** Allowed roots for explicit `outputPath` and `referenceImagePaths` (e.g. session repoPath + axHome/dev-studio). */
  allowedRoots: string[];
  /** Optional session repoPath used to resolve relative `outputPath` / `referenceImagePaths`. */
  workspaceRoot?: string;
  /** Optional `fetch` override for testing the Gemini REST API fallback. */
  fetchImpl?: typeof fetch;
  /** Optional `execFile` override for testing the `agy` CLI primary path. */
  execImpl?: ImageGenExec;
  /** Optional `agy` binary path override for testing (`null` simulates `agy` not installed). */
  agyBin?: string | null;
  /** Optional API base URL override for testing (defaults to Gemini v1beta endpoint). */
  apiBaseUrl?: string;
  /** Request timeout in ms (default 120_000). */
  timeoutMs?: number;
  /** Optional process env override for testing. */
  env?: NodeJS.ProcessEnv;
}

export interface ImageGenResult {
  ok: boolean;
  engine?: ImageGenEngine;
  path?: string;
  model?: string;
  mimeType?: string;
  bytes?: number;
  caption?: string;
  markdown?: string;
  error?: string;
}

function resolveRealSync(p: string): string {
  const abs = path.resolve(p);
  try {
    return fsSync.realpathSync(abs);
  } catch {
    const parent = path.dirname(abs);
    if (parent === abs) return abs;
    return path.join(resolveRealSync(parent), path.basename(abs));
  }
}

function isInsideRoot(targetReal: string, rootReal: string): boolean {
  const cleanRoot = rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`;
  return targetReal === rootReal || targetReal.startsWith(cleanRoot);
}

/** Confines a candidate file path strictly inside one of `allowedRoots` after canonical symlink resolution. */
export function resolveConfinedImagePath(
  candidate: string,
  allowedRoots: readonly string[],
  workspaceRoot?: string,
): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return null;
  const resolved = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : workspaceRoot
      ? path.resolve(workspaceRoot, trimmed)
      : null;
  if (!resolved) return null;
  const realTarget = resolveRealSync(resolved);
  const realRoots = allowedRoots.filter(Boolean).map((r) => resolveRealSync(r));
  if (!realRoots.some((root) => isInsideRoot(realTarget, root))) return null;
  return realTarget;
}

export function resolveImageApiKey(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const candidate of [explicit, env.GEMINI_API_KEY, env.GOOGLE_API_KEY, env.NANOBANANA_API_KEY]) {
    if (typeof candidate === 'string' && candidate.trim()) return candidate.trim();
  }
  return undefined;
}

export function buildModelChain(requested?: string, defaultModel?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = [
    requested?.trim(),
    defaultModel?.trim(),
    env.AX_IMAGE_MODEL?.trim(),
    ...FALLBACK_IMAGE_MODELS,
  ].filter((m): m is string => Boolean(m && SAFE_MODEL_RE.test(m)));
  return [...new Set(candidates)];
}

/** Returns an executable path to the local `agy` CLI when installed, or `undefined` when unavailable. */
export function detectAgyImageBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidate = resolveAgyBin({ env });
  if (!candidate) return undefined;
  if (path.isAbsolute(candidate)) {
    try {
      fsSync.accessSync(candidate, fsSync.constants.X_OK);
      return candidate;
    } catch {
      return undefined;
    }
  }
  const pathDirs = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    const full = path.join(dir, candidate);
    try {
      if (fsSync.statSync(full).isFile()) {
        fsSync.accessSync(full, fsSync.constants.X_OK);
        return full;
      }
    } catch { /* next */ }
  }
  return undefined;
}

function extensionForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes('jpeg') || lower.includes('jpg')) return '.jpg';
  if (lower.includes('webp')) return '.webp';
  return '.png';
}

function mimeForExtension(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.jpg' || ext === '.jpeg') return 'image/jpeg';
  if (ext === '.webp') return 'image/webp';
  if (ext === '.gif') return 'image/gif';
  return 'image/png';
}

function detectImageMime(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return 'image/png';
  }
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'image/jpeg';
  }
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function isModelNotFoundResponse(status: number, bodyText: string): boolean {
  if (status === 404) return true;
  if (status === 400 && /model.*not found|not supported for generateContent|does not support.*image/i.test(bodyText)) {
    return true;
  }
  return false;
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  return text.split(secret).join('[REDACTED]');
}

function extractImagePathsFromText(text: string): string[] {
  const matches = text.match(/\/[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp)/gi) ?? [];
  return [...new Set(matches)];
}

const defaultExec: ImageGenExec = async (bin, args, opts) => {
  const { stdout, stderr } = await execFileAsync(bin, args, {
    cwd: opts.cwd,
    env: opts.env,
    timeout: opts.timeoutMs,
    maxBuffer: 16 * 1024 * 1024,
  });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

async function generateViaAgyCli(params: {
  agyBin: string;
  prompt: string;
  aspectRatio?: string;
  savePath: string;
  referencePaths: string[];
  timeoutMs: number;
  env: NodeJS.ProcessEnv;
  execImpl: ImageGenExec;
}): Promise<ImageGenResult> {
  await fs.mkdir(path.dirname(params.savePath), { recursive: true, mode: 0o700 });
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `${AX_AGY_WORKDIR_PREFIX}img-`));
  const workDir = path.join(tempRoot, 'work');
  await fs.mkdir(workDir, { recursive: true, mode: 0o700 });

  const addDirs = [...new Set([path.dirname(params.savePath), ...params.referencePaths.map((p) => path.dirname(p))])];
  const promptLines = [
    AX_HEADLESS_MARKER,
    'Use your built-in Nano Banana 3 image generation tool (image-generator) to generate or edit the requested image.',
    `Prompt: ${params.prompt}`,
    ...(params.aspectRatio ? [`Aspect ratio: ${params.aspectRatio}`] : []),
    ...(params.referencePaths.length
      ? [`Reference image files to edit or match style:\n${params.referencePaths.map((p) => `- ${p}`).join('\n')}`]
      : []),
    `Save or copy the final generated image file directly to this exact path: ${params.savePath}`,
    'Do NOT create SVG code or ask follow-up questions. Reply ONLY with the saved file path once the image file is written.',
  ];

  const driverModel = params.env.AX_AGY_IMAGE_MODEL?.trim() || DEFAULT_AGY_IMAGE_DRIVER_MODEL;
  const timeoutSec = Math.max(30, Math.min(240, Math.round(params.timeoutMs / 1000)));
  const args: string[] = [
    '--dangerously-skip-permissions',
    '--output-format',
    'json',
    '--model',
    driverModel,
    '--print-timeout',
    `${timeoutSec}s`,
    ...addDirs.flatMap((dir) => ['--add-dir', dir]),
    '--print',
    promptLines.join('\n\n'),
  ];

  try {
    const { stdout, stderr } = await params.execImpl(params.agyBin, args, {
      cwd: workDir,
      env: params.env,
      timeoutMs: params.timeoutMs + 10_000,
    });

    let responseText = stdout;
    try {
      const parsed = JSON.parse(stdout) as { status?: string; response?: string; error?: string };
      if (parsed.status === 'ERROR' || parsed.error) {
        return {
          ok: false,
          engine: 'agy',
          error: `agy Nano Banana 3 호출 실패: ${parsed.error || parsed.response || stderr || 'unknown error'}`,
        };
      }
      if (typeof parsed.response === 'string') responseText = parsed.response;
    } catch {
      // Plain text stdout fallback
    }

    // Check if the image was written directly to `savePath`; otherwise check paths mentioned in `responseText`,
    // strictly confined via realpath to `workDir` or `savePath` only (never copy arbitrary files from disk).
    let finalPath = params.savePath;
    let buf: Buffer | undefined;
    const realWorkDir = await fs.realpath(workDir).catch(() => resolveRealSync(workDir));
    const realSavePath = resolveRealSync(params.savePath);
    try {
      buf = await fs.readFile(params.savePath);
    } catch {
      for (const candidate of extractImagePathsFromText(responseText)) {
        try {
          const realCandidate = await fs.realpath(candidate);
          if (realCandidate !== realSavePath && !isInsideRoot(realCandidate, realWorkDir)) {
            continue;
          }
          const st = await fs.stat(realCandidate);
          if (!st.isFile() || st.size <= 0 || st.size > MAX_GENERATED_BYTES) continue;
          const data = await fs.readFile(realCandidate);
          if (detectImageMime(data)) {
            const tmpPath = `${params.savePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
            await fs.writeFile(tmpPath, data);
            await fs.rename(tmpPath, params.savePath);
            buf = data;
            finalPath = params.savePath;
            break;
          }
        } catch { /* try next candidate */ }
      }
    }

    if (!buf || !buf.length) {
      return {
        ok: false,
        engine: 'agy',
        error: `agy가 이미지 파일을 생성하지 못했어요.${responseText.trim() ? ` (${responseText.trim().slice(0, 180)})` : ''}`,
      };
    }

    const mimeType = detectImageMime(buf);
    if (!mimeType) {
      return {
        ok: false,
        engine: 'agy',
        error: '생성된 파일이 유효한 이미지 형식(PNG/JPEG/WebP)이 아니에요.',
      };
    }

    const safeAlt = params.prompt.replace(/[\[\]\r\n]+/g, ' ').trim().slice(0, 60) || 'Generated image';
    return {
      ok: true,
      engine: 'agy',
      path: finalPath,
      model: 'nano-banana-3 (agy)',
      mimeType,
      bytes: buf.length,
      markdown: `![${safeAlt}](${finalPath})`,
    };
  } catch (err) {
    const msg = (err as Error)?.message ?? String(err);
    return {
      ok: false,
      engine: 'agy',
      error: `agy Nano Banana 3 실행 오류: ${msg.slice(0, 240)}`,
    };
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType?: string; data?: string };
  inline_data?: { mime_type?: string; data?: string };
}

interface GeminiResponse {
  candidates?: Array<{
    content?: { parts?: GeminiPart[] };
    finishReason?: string;
  }>;
  error?: { code?: number; message?: string; status?: string };
}

/**
 * Generates or edits an image using Nano Banana 3:
 * - Prefers local signed-in `agy` CLI (zero API key needed).
 * - Falls back to Gemini Image REST API when `agy` is unavailable and an API key is configured.
 */
export async function generateNanoBananaImage(
  input: ImageGenInput,
  opts: ImageGenOptions,
): Promise<ImageGenResult> {
  const prompt = (input.prompt ?? '').trim().slice(0, MAX_PROMPT_CHARS);
  if (!prompt) {
    return { ok: false, error: '이미지 생성 프롬프트(prompt)를 입력해 주세요.' };
  }

  const aspectRatio = input.aspectRatio?.trim();
  if (aspectRatio && !VALID_ASPECT_RATIOS.has(aspectRatio)) {
    return {
      ok: false,
      error: `지원하지 않는 화면 비율이에요: ${aspectRatio}. (1:1, 16:9, 9:16, 4:3, 3:4 중 선택해 주세요.)`,
    };
  }

  const allowedRoots = [...new Set([...opts.allowedRoots, opts.outputDir].filter(Boolean))];
  let explicitOutputPath: string | undefined;
  if (input.outputPath?.trim()) {
    const confined = resolveConfinedImagePath(input.outputPath, allowedRoots, opts.workspaceRoot);
    if (!confined) {
      return { ok: false, error: '출력 파일 경로는 현재 워크스페이스 또는 Latte 생성 이미지 폴더 안에 있어야 해요.' };
    }
    if (!VALID_IMAGE_EXTENSIONS.has(path.extname(confined).toLowerCase())) {
      return { ok: false, error: '출력 파일은 이미지 확장자(.png, .jpg, .jpeg, .webp)만 허용돼요.' };
    }
    explicitOutputPath = confined;
  }

  const confinedRefPaths: string[] = [];
  const refPaths = Array.isArray(input.referenceImagePaths) ? input.referenceImagePaths.slice(0, MAX_REFERENCE_IMAGES) : [];
  for (const rawRef of refPaths) {
    if (typeof rawRef !== 'string' || !rawRef.trim()) continue;
    const confinedRef = resolveConfinedImagePath(rawRef, allowedRoots, opts.workspaceRoot);
    if (!confinedRef) {
      return { ok: false, error: `참조 이미지 경로가 허용된 워크스페이스 밖에 있어요: ${rawRef}` };
    }
    if (!VALID_IMAGE_EXTENSIONS.has(path.extname(confinedRef).toLowerCase())) {
      return { ok: false, error: `참조 이미지는 .png, .jpg, .jpeg, .webp 확장자만 허용돼요: ${path.basename(confinedRef)}` };
    }
    try {
      const stat = await fs.stat(confinedRef);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_REFERENCE_BYTES) {
        return { ok: false, error: `참조 이미지를 읽을 수 없거나 10MB를 넘어요: ${path.basename(confinedRef)}` };
      }
      confinedRefPaths.push(confinedRef);
    } catch {
      return { ok: false, error: `참조 이미지를 찾지 못했어요: ${rawRef}` };
    }
  }

  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestedEngine = input.engine ?? 'auto';
  const resolvedAgyBin = opts.agyBin === undefined ? detectAgyImageBin(env) : (opts.agyBin ?? undefined);
  const apiKey = resolveImageApiKey(opts.apiKey, env);

  // 1. Primary path: local signed-in `agy` CLI (no API key required!)
  let agyError: string | undefined;
  if (requestedEngine !== 'api' && resolvedAgyBin) {
    const savePath = explicitOutputPath
      ?? path.join(opts.outputDir, `nanobanana3-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}.png`);
    const agyRes = await generateViaAgyCli({
      agyBin: resolvedAgyBin,
      prompt,
      ...(aspectRatio ? { aspectRatio } : {}),
      savePath,
      referencePaths: confinedRefPaths,
      timeoutMs,
      env,
      execImpl: opts.execImpl ?? defaultExec,
    });
    if (agyRes.ok) return agyRes;
    agyError = agyRes.error;
    if (requestedEngine === 'agy' || !apiKey) {
      return agyRes;
    }
  }

  // 2. Fallback path: Gemini REST API (when `agy` is not installed or failed and an API key is configured)
  if (!apiKey) {
    return {
      ok: false,
      error: agyError
        ?? 'Nano Banana 3 이미지 생성을 위해 Antigravity CLI(`agy login`)에 로그인하거나, 설정 → AI 모델 & CLI에서 Gemini API 키를 입력해 주세요.',
    };
  }

  const parts: Array<Record<string, unknown>> = [];
  for (const confinedRef of confinedRefPaths) {
    const data = await fs.readFile(confinedRef);
    parts.push({
      inlineData: {
        mimeType: mimeForExtension(confinedRef),
        data: data.toString('base64'),
      },
    });
  }
  parts.push({ text: prompt });

  const models = buildModelChain(input.model, opts.defaultModel, env);
  const fetchFn = opts.fetchImpl ?? fetch;
  const apiBase = (opts.apiBaseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');

  const requestBody: Record<string, unknown> = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['IMAGE', 'TEXT'],
      ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
    },
  };

  let lastError = agyError ?? '이미지 생성에 실패했어요.';
  for (let i = 0; i < models.length; i++) {
    const model = models[i]!;
    const endpoint = `${apiBase}/models/${encodeURIComponent(model)}:generateContent`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(requestBody),
        signal: controller.signal,
      });
      const rawText = await res.text();
      if (!res.ok) {
        let parsedMsg = rawText.slice(0, 300);
        try {
          const parsed = JSON.parse(rawText) as GeminiResponse;
          if (parsed.error?.message) parsedMsg = parsed.error.message;
        } catch { /* raw text */ }
        const safeMsg = redactSecret(parsedMsg, apiKey);
        if (isModelNotFoundResponse(res.status, rawText) && i + 1 < models.length) {
          lastError = `${model}: ${safeMsg}`;
          continue;
        }
        return {
          ok: false,
          engine: 'api',
          model,
          error: `Nano Banana 3 API 오류 (HTTP ${res.status}): ${safeMsg}`,
        };
      }

      let parsed: GeminiResponse;
      try {
        parsed = JSON.parse(rawText) as GeminiResponse;
      } catch {
        return { ok: false, engine: 'api', model, error: '이미지 API 응답 JSON을 해석하지 못했어요.' };
      }

      const candidateParts = parsed.candidates?.[0]?.content?.parts ?? [];
      let imageBase64: string | undefined;
      let mimeType = 'image/png';
      const captions: string[] = [];

      for (const p of candidateParts) {
        if (typeof p.text === 'string' && p.text.trim()) captions.push(p.text.trim());
        const inline = p.inlineData ?? (p.inline_data ? { mimeType: p.inline_data.mime_type, data: p.inline_data.data } : undefined);
        if (!imageBase64 && inline?.data) {
          imageBase64 = inline.data;
          if (inline.mimeType) mimeType = inline.mimeType;
        }
      }

      if (!imageBase64) {
        const reason = parsed.candidates?.[0]?.finishReason;
        const captionMsg = captions.join(' ').slice(0, 200);
        lastError = `이미지가 반환되지 않았어요${reason ? ` (${reason})` : ''}${captionMsg ? `: ${captionMsg}` : '.'}`;
        if (i + 1 < models.length) continue;
        return { ok: false, engine: 'api', model, error: lastError };
      }

      const bytes = Buffer.from(imageBase64, 'base64');
      if (!bytes.length) {
        return { ok: false, engine: 'api', model, error: '빈 이미지 데이터가 반환됐어요.' };
      }

      const ext = extensionForMime(mimeType);
      const savePath = explicitOutputPath
        ? explicitOutputPath
        : path.join(opts.outputDir, `nanobanana3-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}${ext}`);

      await fs.mkdir(path.dirname(savePath), { recursive: true, mode: 0o700 });
      const tmpPath = `${savePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
      await fs.writeFile(tmpPath, bytes);
      await fs.rename(tmpPath, savePath);

      const safeAlt = prompt.replace(/[\[\]\r\n]+/g, ' ').trim().slice(0, 60) || 'Generated image';
      const caption = captions.join('\n').trim() || undefined;
      return {
        ok: true,
        engine: 'api',
        path: savePath,
        model,
        mimeType,
        bytes: bytes.length,
        ...(caption ? { caption } : {}),
        markdown: `![${safeAlt}](${savePath})`,
      };
    } catch (err) {
      const msg = redactSecret((err as Error)?.message ?? String(err), apiKey);
      if ((err as { name?: string })?.name === 'AbortError') {
        return { ok: false, engine: 'api', model, error: `Nano Banana 3 이미지 생성 시간이 초과됐어요 (${Math.round(timeoutMs / 1000)}초).` };
      }
      return { ok: false, engine: 'api', model, error: `Nano Banana 3 이미지 생성 요청 실패: ${msg}` };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, error: lastError };
}
