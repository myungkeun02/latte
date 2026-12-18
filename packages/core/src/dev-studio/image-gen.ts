/**
 * Built-in Nano Banana 3 Image & Logo Generation Engine (`generate_image` MCP tool).
 *
 * Calls Google's Gemini image generation REST API (`generateContent` with `responseModalities: ["IMAGE", "TEXT"]`)
 * defaulting to Nano Banana 3 (`gemini-nano-banana-3`) with clean fallback to compatible Gemini image models
 * (`gemini-3-pro-image-preview`, `gemini-2.5-flash-image`) if a model alias is unavailable on the caller's key.
 *
 * Security invariants:
 * - API key is sent exclusively via `x-goog-api-key` header (never URL query strings, logs, or returned payloads).
 * - Output paths and optional reference image paths are strictly confined inside the session workspace or
 *   `<axHome>/dev-studio/generated` using canonical `realpath` containment checks (blocking symlink escapes).
 */
import crypto from 'node:crypto';
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import path from 'node:path';

export const DEFAULT_IMAGE_MODEL = 'gemini-nano-banana-3';
export const FALLBACK_IMAGE_MODELS: readonly string[] = [
  'gemini-nano-banana-3',
  'gemini-3-pro-image-preview',
  'gemini-2.5-flash-image',
];

export const VALID_ASPECT_RATIOS = new Set(['1:1', '16:9', '9:16', '4:3', '3:4']);
const SAFE_MODEL_RE = /^[a-zA-Z0-9._-]{2,80}$/;
const MAX_PROMPT_CHARS = 4_000;
const MAX_REFERENCE_IMAGES = 4;
const MAX_REFERENCE_BYTES = 10 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 90_000;

export interface ImageGenInput {
  prompt: string;
  aspectRatio?: string;
  outputPath?: string;
  referenceImagePaths?: string[];
  model?: string;
}

export interface ImageGenOptions {
  /** Preferred API key (e.g. from `~/.ax-devstudio/settings.json`). Falls back to env vars. */
  apiKey?: string;
  /** Default image model (defaults to `AX_IMAGE_MODEL` or `gemini-nano-banana-3`). */
  defaultModel?: string;
  /** Default directory for auto-named outputs (e.g. `<axHome>/dev-studio/generated`). */
  outputDir: string;
  /** Allowed roots for explicit `outputPath` and `referenceImagePaths` (e.g. session repoPath + axHome/dev-studio). */
  allowedRoots: string[];
  /** Optional session repoPath used to resolve relative `outputPath` / `referenceImagePaths`. */
  workspaceRoot?: string;
  /** Optional `fetch` override for testing. */
  fetchImpl?: typeof fetch;
  /** Optional API base URL override for testing (defaults to Gemini v1beta endpoint). */
  apiBaseUrl?: string;
  /** Request timeout per model attempt in ms (default 90_000). */
  timeoutMs?: number;
  /** Optional process env override for testing. */
  env?: NodeJS.ProcessEnv;
}

export interface ImageGenResult {
  ok: boolean;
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
 * Generates or edits an image using Nano Banana 3 (Gemini image generation API) and writes it to disk.
 */
export async function generateNanoBananaImage(
  input: ImageGenInput,
  opts: ImageGenOptions,
): Promise<ImageGenResult> {
  const prompt = (input.prompt ?? '').trim().slice(0, MAX_PROMPT_CHARS);
  if (!prompt) {
    return { ok: false, error: '이미지 생성 프롬프트(prompt)를 입력해 주세요.' };
  }

  const env = opts.env ?? process.env;
  const apiKey = resolveImageApiKey(opts.apiKey, env);
  if (!apiKey) {
    return {
      ok: false,
      error:
        'Nano Banana 3 이미지 생성을 위해 Gemini API 키가 필요해요. 설정 → AI 모델 & CLI에서 Gemini API 키를 입력하거나 GEMINI_API_KEY 환경 변수를 설정해 주세요.',
    };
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
    explicitOutputPath = confined;
  }

  const parts: Array<Record<string, unknown>> = [];
  const refPaths = Array.isArray(input.referenceImagePaths) ? input.referenceImagePaths.slice(0, MAX_REFERENCE_IMAGES) : [];
  for (const rawRef of refPaths) {
    if (typeof rawRef !== 'string' || !rawRef.trim()) continue;
    const confinedRef = resolveConfinedImagePath(rawRef, allowedRoots, opts.workspaceRoot);
    if (!confinedRef) {
      return { ok: false, error: `참조 이미지 경로가 허용된 워크스페이스 밖에 있어요: ${rawRef}` };
    }
    try {
      const stat = await fs.stat(confinedRef);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_REFERENCE_BYTES) {
        return { ok: false, error: `참조 이미지를 읽을 수 없거나 10MB를 넘어요: ${path.basename(confinedRef)}` };
      }
      const data = await fs.readFile(confinedRef);
      parts.push({
        inlineData: {
          mimeType: mimeForExtension(confinedRef),
          data: data.toString('base64'),
        },
      });
    } catch {
      return { ok: false, error: `참조 이미지를 찾지 못했어요: ${rawRef}` };
    }
  }
  parts.push({ text: prompt });

  const models = buildModelChain(input.model, opts.defaultModel, env);
  const fetchFn = opts.fetchImpl ?? fetch;
  const apiBase = (opts.apiBaseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const requestBody: Record<string, unknown> = {
    contents: [{ role: 'user', parts }],
    generationConfig: {
      responseModalities: ['IMAGE', 'TEXT'],
      ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}),
    },
  };

  let lastError = '이미지 생성에 실패했어요.';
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
          model,
          error: `Nano Banana 3 API 오류 (HTTP ${res.status}): ${safeMsg}`,
        };
      }

      let parsed: GeminiResponse;
      try {
        parsed = JSON.parse(rawText) as GeminiResponse;
      } catch {
        return { ok: false, model, error: '이미지 API 응답 JSON을 해석하지 못했어요.' };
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
        return { ok: false, model, error: lastError };
      }

      const bytes = Buffer.from(imageBase64, 'base64');
      if (!bytes.length) {
        return { ok: false, model, error: '빈 이미지 데이터가 반환됐어요.' };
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
        return { ok: false, model, error: `Nano Banana 3 이미지 생성 시간이 초과됐어요 (${Math.round(timeoutMs / 1000)}초).` };
      }
      return { ok: false, model, error: `Nano Banana 3 이미지 생성 요청 실패: ${msg}` };
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, error: lastError };
}
