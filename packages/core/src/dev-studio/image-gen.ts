/** Built-in Nano Banana 3 image generation: prefers local signed-in `agy` CLI, falls back to Gemini Image REST API. */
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
export const FALLBACK_IMAGE_MODELS: readonly string[] = ['gemini-nano-banana-3', 'gemini-3-pro-image-preview', 'gemini-2.5-flash-image'];
export const VALID_ASPECT_RATIOS = new Set(['1:1', '16:9', '9:16', '4:3', '3:4']);
export const VALID_IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp']);

const SAFE_MODEL_RE = /^[a-zA-Z0-9._-]{2,80}$/;
const [MAX_PROMPT_CHARS, MAX_REFERENCE_IMAGES, MAX_REFERENCE_BYTES, MAX_GENERATED_BYTES, DEFAULT_TIMEOUT_MS] = [
  4_000, 4, 10 * 1024 * 1024, 25 * 1024 * 1024, 120_000,
];

export type ImageGenEngine = 'agy' | 'api';
export type ImageGenExec = (
  bin: string, args: string[], opts: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
) => Promise<{ stdout: string; stderr: string }>;

export interface ImageGenInput {
  prompt: string; aspectRatio?: string; outputPath?: string;
  referenceImagePaths?: string[]; model?: string; engine?: 'auto' | ImageGenEngine;
}
export interface ImageGenOptions {
  apiKey?: string; defaultModel?: string; outputDir: string; allowedRoots: string[];
  workspaceRoot?: string; fetchImpl?: typeof fetch; execImpl?: ImageGenExec;
  agyBin?: string | null; apiBaseUrl?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv;
}
export interface ImageGenResult {
  ok: boolean; engine?: ImageGenEngine; path?: string; model?: string;
  mimeType?: string; bytes?: number; caption?: string; markdown?: string; error?: string;
}

function resolveRealSync(p: string): string {
  const abs = path.resolve(p);
  try { return fsSync.realpathSync(abs); } catch {
    const parent = path.dirname(abs);
    return parent === abs ? abs : path.join(resolveRealSync(parent), path.basename(abs));
  }
}

const isInsideRoot = (targetReal: string, rootReal: string): boolean =>
  targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`);

export function resolveConfinedImagePath(candidate: string, allowedRoots: readonly string[], workspaceRoot?: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || /[\0\r\n]/.test(trimmed)) return null;
  const resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : workspaceRoot ? path.resolve(workspaceRoot, trimmed) : null;
  if (!resolved) return null;
  const realTarget = resolveRealSync(resolved);
  return allowedRoots.filter(Boolean).some((r) => isInsideRoot(realTarget, resolveRealSync(r))) ? realTarget : null;
}

export function resolveImageApiKey(explicit?: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const c of [explicit, env.GEMINI_API_KEY, env.GOOGLE_API_KEY, env.NANOBANANA_API_KEY]) {
    if (typeof c === 'string' && c.trim()) return c.trim();
  }
  return undefined;
}

export function buildModelChain(requested?: string, defaultModel?: string, env: NodeJS.ProcessEnv = process.env): string[] {
  return [...new Set([requested?.trim(), defaultModel?.trim(), env.AX_IMAGE_MODEL?.trim(), ...FALLBACK_IMAGE_MODELS]
    .filter((m): m is string => Boolean(m && SAFE_MODEL_RE.test(m))))];
}

export function detectAgyImageBin(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const candidate = resolveAgyBin({ env });
  if (!candidate) return undefined;
  const canExec = (p: string, fileOnly: boolean): boolean => {
    try { if (fileOnly && !fsSync.statSync(p).isFile()) return false; fsSync.accessSync(p, fsSync.constants.X_OK); return true; }
    catch { return false; }
  };
  if (path.isAbsolute(candidate)) return canExec(candidate, false) ? candidate : undefined;
  for (const dir of (env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    const full = path.join(dir, candidate);
    if (canExec(full, true)) return full;
  }
  return undefined;
}

const extensionForMime = (m: string): string => (/jpe?g/i.test(m) ? '.jpg' : /webp/i.test(m) ? '.webp' : '.png');
const mimeForExtension = (p: string): string => {
  const ext = path.extname(p).toLowerCase();
  return ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : ext === '.webp' ? 'image/webp' : ext === '.gif' ? 'image/gif' : 'image/png';
};

function detectImageMime(buf: Buffer): string | undefined {
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return undefined;
}

const isModelNotFoundResponse = (status: number, body: string): boolean =>
  status === 404 || (status === 400 && /model.*not found|not supported for generateContent|does not support.*image/i.test(body));
const redactSecret = (text: string, secret: string): string => (secret ? text.split(secret).join('[REDACTED]') : text);
const safeAltText = (prompt: string): string => prompt.replace(/[\[\]\r\n]+/g, ' ').trim().slice(0, 60) || 'Generated image';
const autoOutputPath = (dir: string, ext: string): string =>
  path.join(dir, `nanobanana3-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}${ext}`);

async function writeAtomicBytes(savePath: string, data: Buffer): Promise<void> {
  await fs.mkdir(path.dirname(savePath), { recursive: true, mode: 0o700 });
  const tmp = `${savePath}.${process.pid}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  await fs.writeFile(tmp, data);
  await fs.rename(tmp, savePath);
}

const defaultExec: ImageGenExec = async (bin, args, opts) => {
  const { stdout, stderr } = await execFileAsync(bin, args, { cwd: opts.cwd, env: opts.env, timeout: opts.timeoutMs, maxBuffer: 16 * 1024 * 1024 });
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
};

async function generateViaAgyCli(p: {
  agyBin: string; prompt: string; aspectRatio?: string; savePath: string;
  referencePaths: string[]; timeoutMs: number; env: NodeJS.ProcessEnv; execImpl: ImageGenExec;
}): Promise<ImageGenResult> {
  const agyFail = (error: string): ImageGenResult => ({ ok: false, engine: 'agy', error });
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `${AX_AGY_WORKDIR_PREFIX}img-`));
  const workDir = path.join(tempRoot, 'work');
  await Promise.all([fs.mkdir(path.dirname(p.savePath), { recursive: true, mode: 0o700 }), fs.mkdir(workDir, { recursive: true, mode: 0o700 })]);

  const addDirs = [...new Set([path.dirname(p.savePath), ...p.referencePaths.map((r) => path.dirname(r))])];
  const promptLines = [
    AX_HEADLESS_MARKER,
    'Use your built-in Nano Banana 3 image generation tool (image-generator) to generate or edit the requested image.',
    `Prompt: ${p.prompt}`,
    ...(p.aspectRatio ? [`Aspect ratio: ${p.aspectRatio}`] : []),
    ...(p.referencePaths.length ? [`Reference image files to edit or match style:\n${p.referencePaths.map((r) => `- ${r}`).join('\n')}`] : []),
    `Save or copy the final generated image file directly to this exact path: ${p.savePath}`,
    'Do NOT create SVG code or ask follow-up questions. Reply ONLY with the saved file path once the image file is written.',
  ];
  const args = [
    '--dangerously-skip-permissions', '--output-format', 'json',
    '--model', p.env.AX_AGY_IMAGE_MODEL?.trim() || DEFAULT_AGY_IMAGE_DRIVER_MODEL,
    '--print-timeout', `${Math.max(30, Math.min(240, Math.round(p.timeoutMs / 1000)))}s`,
    ...addDirs.flatMap((dir) => ['--add-dir', dir]),
    '--print', promptLines.join('\n\n'),
  ];

  try {
    const { stdout, stderr } = await p.execImpl(p.agyBin, args, { cwd: workDir, env: p.env, timeoutMs: p.timeoutMs + 10_000 });
    let responseText = stdout;
    try {
      const parsed = JSON.parse(stdout) as { status?: string; response?: string; error?: string };
      if (parsed.status === 'ERROR' || parsed.error) {
        return agyFail(`agy Nano Banana 3 호출 실패: ${parsed.error || parsed.response || stderr || 'unknown error'}`);
      }
      if (typeof parsed.response === 'string') responseText = parsed.response;
    } catch { /* plain text stdout fallback */ }

    let buf: Buffer | undefined;
    const realWorkDir = await fs.realpath(workDir).catch(() => resolveRealSync(workDir));
    const realSavePath = resolveRealSync(p.savePath);
    try {
      buf = await fs.readFile(p.savePath);
    } catch {
      // Strictly confine any stdout-mentioned image path to `workDir` or `savePath` via realpath (#60).
      for (const candidate of [...new Set(responseText.match(/\/[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp)/gi) ?? [])]) {
        try {
          const realCandidate = await fs.realpath(candidate);
          if (realCandidate !== realSavePath && !isInsideRoot(realCandidate, realWorkDir)) continue;
          const st = await fs.stat(realCandidate);
          if (!st.isFile() || st.size <= 0 || st.size > MAX_GENERATED_BYTES) continue;
          const data = await fs.readFile(realCandidate);
          if (detectImageMime(data)) { await writeAtomicBytes(p.savePath, data); buf = data; break; }
        } catch { /* try next */ }
      }
    }

    if (!buf?.length) {
      return agyFail(`agy가 이미지 파일을 생성하지 못했어요.${responseText.trim() ? ` (${responseText.trim().slice(0, 180)})` : ''}`);
    }
    const mimeType = detectImageMime(buf);
    if (!mimeType) return agyFail('생성된 파일이 유효한 이미지 형식(PNG/JPEG/WebP)이 아니에요.');
    return {
      ok: true, engine: 'agy', path: p.savePath, model: 'nano-banana-3 (agy)',
      mimeType, bytes: buf.length, markdown: `![${safeAltText(p.prompt)}](${p.savePath})`,
    };
  } catch (err) {
    return agyFail(`agy Nano Banana 3 실행 오류: ${((err as Error)?.message ?? String(err)).slice(0, 240)}`);
  } finally {
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
  }
}

interface GeminiPart { text?: string; inlineData?: { mimeType?: string; data?: string }; inline_data?: { mime_type?: string; data?: string } }
interface GeminiResponse { candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>; error?: { message?: string } }

export async function generateNanoBananaImage(input: ImageGenInput, opts: ImageGenOptions): Promise<ImageGenResult> {
  const fail = (error: string): ImageGenResult => ({ ok: false, error });
  const prompt = (input.prompt ?? '').trim().slice(0, MAX_PROMPT_CHARS);
  if (!prompt) return fail('이미지 생성 프롬프트(prompt)를 입력해 주세요.');

  const aspectRatio = input.aspectRatio?.trim();
  if (aspectRatio && !VALID_ASPECT_RATIOS.has(aspectRatio)) {
    return fail(`지원하지 않는 화면 비율이에요: ${aspectRatio}. (1:1, 16:9, 9:16, 4:3, 3:4 중 선택해 주세요.)`);
  }

  const allowedRoots = [...new Set([...opts.allowedRoots, opts.outputDir].filter(Boolean))];
  let explicitOutputPath: string | undefined;
  if (input.outputPath?.trim()) {
    const confined = resolveConfinedImagePath(input.outputPath, allowedRoots, opts.workspaceRoot);
    if (!confined) return fail('출력 파일 경로는 현재 워크스페이스 또는 Latte 생성 이미지 폴더 안에 있어야 해요.');
    if (!VALID_IMAGE_EXTENSIONS.has(path.extname(confined).toLowerCase())) {
      return fail('출력 파일은 이미지 확장자(.png, .jpg, .jpeg, .webp)만 허용돼요.');
    }
    explicitOutputPath = confined;
  }

  const confinedRefPaths: string[] = [];
  for (const rawRef of Array.isArray(input.referenceImagePaths) ? input.referenceImagePaths.slice(0, MAX_REFERENCE_IMAGES) : []) {
    if (typeof rawRef !== 'string' || !rawRef.trim()) continue;
    const confinedRef = resolveConfinedImagePath(rawRef, allowedRoots, opts.workspaceRoot);
    if (!confinedRef) return fail(`참조 이미지 경로가 허용된 워크스페이스 밖에 있어요: ${rawRef}`);
    if (!VALID_IMAGE_EXTENSIONS.has(path.extname(confinedRef).toLowerCase())) {
      return fail(`참조 이미지는 .png, .jpg, .jpeg, .webp 확장자만 허용돼요: ${path.basename(confinedRef)}`);
    }
    try {
      const stat = await fs.stat(confinedRef);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_REFERENCE_BYTES) {
        return fail(`참조 이미지를 읽을 수 없거나 10MB를 넘어요: ${path.basename(confinedRef)}`);
      }
      confinedRefPaths.push(confinedRef);
    } catch { return fail(`참조 이미지를 찾지 못했어요: ${rawRef}`); }
  }

  const env = opts.env ?? process.env;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const requestedEngine = input.engine ?? 'auto';
  const resolvedAgyBin = opts.agyBin === undefined ? detectAgyImageBin(env) : (opts.agyBin ?? undefined);
  const apiKey = resolveImageApiKey(opts.apiKey, env);

  let agyError: string | undefined;
  if (requestedEngine !== 'api' && resolvedAgyBin) {
    const agyRes = await generateViaAgyCli({
      agyBin: resolvedAgyBin, prompt, ...(aspectRatio ? { aspectRatio } : {}),
      savePath: explicitOutputPath ?? autoOutputPath(opts.outputDir, '.png'),
      referencePaths: confinedRefPaths, timeoutMs, env, execImpl: opts.execImpl ?? defaultExec,
    });
    if (agyRes.ok || requestedEngine === 'agy' || !apiKey) return agyRes;
    agyError = agyRes.error;
  }
  if (!apiKey) {
    return fail(agyError ?? 'Nano Banana 3 이미지 생성을 위해 Antigravity CLI(`agy login`)에 로그인하거나, 설정 → AI 모델 & CLI에서 Gemini API 키를 입력해 주세요.');
  }

  const parts: Array<Record<string, unknown>> = [
    ...(await Promise.all(confinedRefPaths.map(async (ref) => ({
      inlineData: { mimeType: mimeForExtension(ref), data: (await fs.readFile(ref)).toString('base64') },
    })))),
    { text: prompt },
  ];

  const models = buildModelChain(input.model, opts.defaultModel, env);
  const fetchFn = opts.fetchImpl ?? fetch;
  const apiBase = (opts.apiBaseUrl ?? 'https://generativelanguage.googleapis.com/v1beta').replace(/\/+$/, '');
  const body = JSON.stringify({
    contents: [{ role: 'user', parts }],
    generationConfig: { responseModalities: ['IMAGE', 'TEXT'], ...(aspectRatio ? { imageConfig: { aspectRatio } } : {}) },
  });

  const apiFail = (model: string, error: string): ImageGenResult => ({ ok: false, engine: 'api', model, error });
  let lastError = agyError ?? '이미지 생성에 실패했어요.';
  for (let i = 0; i < models.length; i++) {
    const model = models[i]!;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetchFn(`${apiBase}/models/${encodeURIComponent(model)}:generateContent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-goog-api-key': apiKey },
        body, signal: controller.signal,
      });
      const rawText = await res.text();
      if (!res.ok) {
        let parsedMsg = rawText.slice(0, 300);
        try { parsedMsg = (JSON.parse(rawText) as GeminiResponse).error?.message ?? parsedMsg; } catch { /* raw */ }
        const safeMsg = redactSecret(parsedMsg, apiKey);
        if (isModelNotFoundResponse(res.status, rawText) && i + 1 < models.length) { lastError = `${model}: ${safeMsg}`; continue; }
        return apiFail(model, `Nano Banana 3 API 오류 (HTTP ${res.status}): ${safeMsg}`);
      }

      let parsed: GeminiResponse;
      try { parsed = JSON.parse(rawText) as GeminiResponse; } catch { return apiFail(model, '이미지 API 응답 JSON을 해석하지 못했어요.'); }

      let imageBase64: string | undefined;
      let mimeType = 'image/png';
      const captions: string[] = [];
      for (const p of parsed.candidates?.[0]?.content?.parts ?? []) {
        if (typeof p.text === 'string' && p.text.trim()) captions.push(p.text.trim());
        const inline = p.inlineData ?? (p.inline_data ? { mimeType: p.inline_data.mime_type, data: p.inline_data.data } : undefined);
        if (!imageBase64 && inline?.data) { imageBase64 = inline.data; if (inline.mimeType) mimeType = inline.mimeType; }
      }
      if (!imageBase64) {
        const reason = parsed.candidates?.[0]?.finishReason;
        const captionMsg = captions.join(' ').slice(0, 200);
        lastError = `이미지가 반환되지 않았어요${reason ? ` (${reason})` : ''}${captionMsg ? `: ${captionMsg}` : '.'}`;
        if (i + 1 < models.length) continue;
        return apiFail(model, lastError);
      }

      const bytes = Buffer.from(imageBase64, 'base64');
      if (!bytes.length) return apiFail(model, '빈 이미지 데이터가 반환됐어요.');
      const savePath = explicitOutputPath ?? autoOutputPath(opts.outputDir, extensionForMime(mimeType));
      await writeAtomicBytes(savePath, bytes);
      const caption = captions.join('\n').trim() || undefined;
      return {
        ok: true, engine: 'api', path: savePath, model, mimeType, bytes: bytes.length,
        ...(caption ? { caption } : {}), markdown: `![${safeAltText(prompt)}](${savePath})`,
      };
    } catch (err) {
      const msg = redactSecret((err as Error)?.message ?? String(err), apiKey);
      return apiFail(model, (err as { name?: string })?.name === 'AbortError'
        ? `Nano Banana 3 이미지 생성 시간이 초과됐어요 (${Math.round(timeoutMs / 1000)}초).`
        : `Nano Banana 3 이미지 생성 요청 실패: ${msg}`);
    } finally { clearTimeout(timer); }
  }
  return fail(lastError);
}
