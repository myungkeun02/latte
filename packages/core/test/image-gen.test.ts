import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_IMAGE_MODEL,
  buildModelChain,
  defaultCoordinatorBlock,
  generateNanoBananaImage,
  recommendOrchestrationRoles,
  resolveConfinedImagePath,
  type ImageGenExec,
} from '../src/index.js';
import { AX_HEADLESS_MARKER } from '../src/dev-studio/headless.js';
import { toolsRule } from '../src/dev-studio/tools-rule.js';

const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=';

const dirs: string[] = [];
async function tmpDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (dirs.length) {
    const dir = dirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe('Nano Banana 3 image generation', () => {
  it('prefers local signed-in agy CLI with zero API key, headless marker, and saves PNG cleanly', async () => {
    const root = await tmpDir('latte-img-agy-');
    const outputDir = path.join(root, 'generated');
    const calls: Array<{ bin: string; args: string[]; cwd: string }> = [];

    const fakeExec: ImageGenExec = async (bin, args, opts) => {
      calls.push({ bin, args, cwd: opts.cwd });
      const promptArg = args[args.indexOf('--print') + 1] ?? '';
      const pathMatch = promptArg.match(/exact path: (\/[^\s]+)/);
      expect(pathMatch).toBeTruthy();
      const target = pathMatch![1]!;
      await fs.writeFile(target, Buffer.from(TINY_PNG_BASE64, 'base64'));
      return {
        stdout: JSON.stringify({ status: 'SUCCESS', response: target }),
        stderr: '',
      };
    };

    const res = await generateNanoBananaImage(
      { prompt: 'Cute minimalist app icon', aspectRatio: '1:1' },
      {
        outputDir,
        allowedRoots: [root],
        workspaceRoot: root,
        agyBin: '/usr/local/bin/agy',
        execImpl: fakeExec,
        env: {},
      },
    );

    expect(res.ok).toBe(true);
    expect(res.engine).toBe('agy');
    expect(res.model).toBe('nano-banana-3 (agy)');
    expect(res.mimeType).toBe('image/png');
    expect(res.path?.startsWith(outputDir)).toBe(true);
    expect(res.markdown).toContain(`](${res.path})`);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.bin).toBe('/usr/local/bin/agy');
    expect(calls[0]!.args).toContain('--dangerously-skip-permissions');
    expect(calls[0]!.args[calls[0]!.args.indexOf('--print') + 1]).toContain(AX_HEADLESS_MARKER);
  });

  it('falls back to Gemini REST API when agy is not installed, sends x-goog-api-key header, and saves PNG', async () => {
    const root = await tmpDir('latte-img-api-');
    const outputDir = path.join(root, 'generated');
    const seen: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];

    const fakeFetch: typeof fetch = async (input, init) => {
      seen.push({
        url: String(input),
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init?.body ?? '{}')),
      });
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  { text: 'Minimalist app logo' },
                  { inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      );
    };

    const res = await generateNanoBananaImage(
      { prompt: 'Minimalist coffee cup developer logo', aspectRatio: '1:1' },
      {
        agyBin: null,
        apiKey: 'test-gemini-secret-123',
        outputDir,
        allowedRoots: [root],
        workspaceRoot: root,
        fetchImpl: fakeFetch,
      },
    );

    expect(res.ok).toBe(true);
    expect(res.engine).toBe('api');
    expect(res.model).toBe(DEFAULT_IMAGE_MODEL);
    expect(res.path).toBeTruthy();
    expect(res.path!.startsWith(outputDir)).toBe(true);
    expect(res.markdown).toContain(`](${res.path})`);
    expect(res.bytes).toBeGreaterThan(20);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toContain(`/models/${DEFAULT_IMAGE_MODEL}:generateContent`);
    expect(seen[0]!.url).not.toContain('test-gemini-secret-123');
    expect(seen[0]!.headers['x-goog-api-key']).toBe('test-gemini-secret-123');
    const saved = await fs.readFile(res.path!);
    expect(saved.length).toBe(res.bytes);
  });

  it('falls back to gemini-3-pro-image-preview when primary API alias returns 404', async () => {
    const root = await tmpDir('latte-img-fb-');
    const outputDir = path.join(root, 'generated');
    const calledUrls: string[] = [];

    const fakeFetch: typeof fetch = async (input) => {
      const u = String(input);
      calledUrls.push(u);
      if (u.includes('gemini-nano-banana-3')) {
        return new Response(
          JSON.stringify({ error: { code: 404, message: 'models/gemini-nano-banana-3 is not found' } }),
          { status: 404 },
        );
      }
      return new Response(
        JSON.stringify({
          candidates: [
            { content: { parts: [{ inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 } }] } },
          ],
        }),
        { status: 200 },
      );
    };

    const res = await generateNanoBananaImage(
      { prompt: 'Clean geometric app icon', outputPath: 'assets/logo.png' },
      {
        agyBin: null,
        apiKey: 'fake-key-xyz',
        outputDir,
        allowedRoots: [root],
        workspaceRoot: root,
        fetchImpl: fakeFetch,
      },
    );

    expect(res.ok).toBe(true);
    expect(res.model).toBe('gemini-3-pro-image-preview');
    expect(calledUrls).toHaveLength(2);
    expect(res.path).toBe(await fs.realpath(path.join(root, 'assets', 'logo.png')));
  });

  it('rejects output paths and reference image paths escaping the allowed workspace roots', async () => {
    const root = await tmpDir('latte-img-sec-');
    const outputDir = path.join(root, 'generated');

    expect(resolveConfinedImagePath('../../etc/passwd', [root], root)).toBeNull();

    const badOut = await generateNanoBananaImage(
      { prompt: 'test', outputPath: '../../escape.png' },
      { agyBin: null, apiKey: 'k', outputDir, allowedRoots: [root], workspaceRoot: root },
    );
    expect(badOut.ok).toBe(false);
    expect(badOut.error).toContain('워크스페이스');

    const badRef = await generateNanoBananaImage(
      { prompt: 'edit', referenceImagePaths: ['/etc/hosts'] },
      { agyBin: null, apiKey: 'k', outputDir, allowedRoots: [root], workspaceRoot: root },
    );
    expect(badRef.ok).toBe(false);
    expect(badRef.error).toContain('허용된 워크스페이스');
  });

  it('redacts API keys from error responses and guides users when neither agy nor key is available', async () => {
    const root = await tmpDir('latte-img-err-');
    const missing = await generateNanoBananaImage(
      { prompt: 'logo' },
      { agyBin: null, outputDir: root, allowedRoots: [root], env: {} },
    );
    expect(missing.ok).toBe(false);
    expect(missing.error).toContain('agy login');

    const leakTest = await generateNanoBananaImage(
      { prompt: 'logo' },
      {
        agyBin: null,
        apiKey: 'SECRET_TOKEN_999',
        outputDir: root,
        allowedRoots: [root],
        fetchImpl: async () => new Response('Invalid key SECRET_TOKEN_999 rejected', { status: 403 }),
      },
    );
    expect(leakTest.ok).toBe(false);
    expect(leakTest.error).not.toContain('SECRET_TOKEN_999');
    expect(leakTest.error).toContain('[REDACTED]');
  });

  it('includes Nano Banana 3 automatic instructions in both coordinator harness and global toolsRule', () => {
    const roles = recommendOrchestrationRoles([
      { id: 'claude:opus', vendor: 'claude', model: 'opus', label: 'Claude Opus', summary: '' },
      { id: 'codex:default', vendor: 'codex', model: '', label: 'Codex', summary: '' },
    ]);
    const block = defaultCoordinatorBlock(roles);
    expect(block).toContain('Nano Banana 3');
    expect(block).toContain('generate_image');
    expect(toolsRule([])).toContain('generate_image');
    expect(buildModelChain(undefined, undefined, {})[0]).toBe('gemini-nano-banana-3');
  });
});
