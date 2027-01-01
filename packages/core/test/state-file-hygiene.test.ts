/** Leftover `.tmp` files of atomic state writes, and lock waits of the session search index. */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DevRunner } from '../src/dev-studio/runner.js';
import { saveStudioSession, studioSessionsDir } from '../src/dev-studio/scanner.js';
import { SessionSearchIndex } from '../src/dev-studio/session-search.js';

let home: string;
beforeEach(async () => { home = await fs.mkdtemp(path.join(os.tmpdir(), 'latte-state-hygiene-')); });
afterEach(async () => { await fs.rm(home, { recursive: true, force: true }); });

describe('atomic state writes', () => {
  it('leaves no temp file behind when saving a session fails', async () => {
    const dir = studioSessionsDir(home);
    // A directory in the target's place makes the final rename fail.
    await fs.mkdir(path.join(dir, 'studio_a.json'), { recursive: true });
    const now = new Date().toISOString();
    await expect(saveStudioSession(home, {
      id: 'studio_a', source: 'studio', title: 't', repoPath: '', model: 'claude:opus', createdAt: now, updatedAt: now, turns: [],
    })).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual(['studio_a.json']);
  });
});

describe('orphan temp files at startup', () => {
  const twoHoursAgo = new Date(Date.now() - 2 * 3_600_000);
  async function put(file: string, old: boolean): Promise<void> {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, '{"cut');
    if (old) await fs.utimes(file, twoHoursAgo, twoHoursAgo);
  }
  async function startRunner(readOnly: boolean): Promise<void> {
    const runner = new DevRunner({ axHome: home, userHome: home, agents: false, readOnly });
    await runner.idle();
    runner.subsessions.close();
  }

  it('removes what a killed daemon left, and nothing else', async () => {
    const dev = path.join(home, 'dev-studio'), sessions = studioSessionsDir(home);
    const orphans = [
      path.join(dev, 'live-turns.json.95138.tmp'),
      path.join(dev, 'orchestration.json.17584.d1e491f7.tmp'),
      path.join(dev, 'projects.json.bak.17584.d1e491f7.tmp'),
      path.join(sessions, 'studio_a.json.89208.0a1b2c3d.tmp'),
    ];
    const kept = [
      path.join(dev, 'orchestration.json'),
      path.join(dev, 'notes.tmp'), // not one of ours
      path.join(dev, 'attach', 'upload.json.1.tmp'), // the owner's attachments
      path.join(sessions, 'studio_a.json'),
    ];
    for (const f of [...orphans, ...kept]) await put(f, true);
    const inFlight = path.join(sessions, 'studio_b.json.4242.0a1b2c3d.tmp'); // another process may be writing it now
    await put(inFlight, false);

    await startRunner(false);

    const exists = (f: string) => fs.stat(f).then(() => true, () => false);
    for (const f of orphans) expect(await exists(f), f).toBe(false);
    for (const f of [...kept, inFlight]) expect(await exists(f), f).toBe(true);
  });

  it('touches nothing in read-only mode', async () => {
    const orphan = path.join(home, 'dev-studio', 'live-turns.json.95138.tmp');
    await put(orphan, true);
    await startRunner(true);
    expect((await fs.stat(orphan)).isFile()).toBe(true);
  });
});

describe('SessionSearchIndex', () => {
  it('waits for another process that holds the write lock', async () => {
    const dbPath = path.join(home, 'search.db');
    const index = new SessionSearchIndex(dbPath);
    const holder = spawn(process.execPath, ['-e', `
      const { DatabaseSync } = require('node:sqlite');
      const db = new DatabaseSync(process.argv[1]);
      db.exec('BEGIN IMMEDIATE');
      process.stdout.write('locked');
      setTimeout(() => { db.exec('COMMIT'); db.close(); }, 400);
    `, dbPath], { stdio: ['ignore', 'pipe', 'ignore'] });
    const exited = once(holder, 'exit');
    try {
      await once(holder.stdout, 'data');
      const turn = { turnIndex: 0, role: 'user' as const, userText: 'relay handshake' };
      expect(index.indexSessionTurns({ sessionId: 's1' }, [turn])).toBe(1);
      expect(index.search('handshake').hits).toHaveLength(1);
    } finally {
      await exited;
      index.close();
    }
  });
});
