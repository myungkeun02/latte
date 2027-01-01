import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { atomicWriteJson } from '../src/storage.js';

let dir: string;
beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-atomic-write-')); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

it('atomicWriteJson leaves no temp file behind when the write fails', async () => {
  // A directory in the target's place makes the final rename fail.
  await fs.mkdir(path.join(dir, 'relay.json'));
  await expect(atomicWriteJson(path.join(dir, 'relay.json'), { machineSecret: 's' })).rejects.toThrow();
  expect(await fs.readdir(dir)).toEqual(['relay.json']);
});
