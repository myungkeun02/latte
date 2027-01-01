/**
 * CLI Environment Detector (`ax-devstudio doctor`).
 */
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  defaultExec,
  DevHub,
  hasAgyCredentials,
  hasCodexLogin,
  LocalDevService,
  resolveAgyBin,
  resolveClaudeBin,
  resolveCodexBin,
  type Exec,
} from '@ax-devstudio/core';
import { resolveDefaultHostId, resolveDefaultHostLabel, resolveStudioHome } from './storage.js';

export interface DoctorToolStatus {
  name: string;
  installed: boolean;
  bin: string;
  version?: string;
  loggedIn?: boolean;
}

export interface DoctorReport {
  ok: true;
  platform: NodeJS.Platform;
  arch: string;
  nodeVersion: string;
  hostname: string;
  hostId: string;
  studioHome: string;
  tools: DoctorToolStatus[];
  sessions: { total: number; bySource: Record<string, number> };
  repos: { total: number; sample: string[] };
  checkedAt: string;
}

function findInPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const userHome = env.HOME ?? os.homedir();
  const dirs = [
    path.join(userHome, '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin',
    ...(env.PATH ?? '').split(path.delimiter),
  ].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try { if (fsSync.statSync(candidate).isFile()) return candidate; } catch { /* continue */ }
  }
  return undefined;
}

async function probeVersion(bin: string, exec: Exec): Promise<{ installed: boolean; version?: string }> {
  const res = await exec(bin, ['--version'], { timeoutMs: 3_000, maxOutputChars: 2048 }).catch(() => ({ code: -1, stdout: '', stderr: '', timedOut: false }));
  if (res.code !== 0) return { installed: false };
  const line = `${res.stdout}\n${res.stderr}`.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
  return { installed: true, ...(line ? { version: line.slice(0, 80) } : {}) };
}

export async function runDoctor(opts: {
  axHome?: string;
  userHome?: string;
  env?: NodeJS.ProcessEnv;
  exec?: Exec;
  scanSessions?: boolean;
  hub?: DevHub;
} = {}): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const userHome = opts.userHome ?? env.HOME ?? os.homedir();
  const studioHome = resolveStudioHome(opts.axHome, env);
  const exec = opts.exec ?? defaultExec;

  const specs: Array<{ name: string; bin: string }> = [
    { name: 'claude', bin: resolveClaudeBin() },
    { name: 'codex', bin: resolveCodexBin() },
    { name: 'agy', bin: resolveAgyBin({ env }) },
    ...(['opencode', 'gemini', 'gh', 'git'] as const).map((name) => ({ name, bin: findInPath(name, env) ?? name })),
  ];

  const [versions, agyLoggedIn] = await Promise.all([
    Promise.all(specs.map((s) => probeVersion(s.bin, exec))),
    hasAgyCredentials(userHome),
  ]);
  const codexLoggedIn = hasCodexLogin(userHome, env);

  const tools: DoctorToolStatus[] = specs.map((s, i) => ({
    name: s.name,
    bin: s.bin,
    ...versions[i]!,
    ...(s.name === 'codex' ? { loggedIn: codexLoggedIn } : s.name === 'agy' ? { loggedIn: agyLoggedIn } : {}),
  }));

  const bySource: Record<string, number> = {};
  let totalSessions = 0;
  let totalRepos = 0;
  let sampleRepos: string[] = [];

  if (opts.scanSessions !== false) {
    let ownedService: LocalDevService | undefined;
    let ownedHub: DevHub | undefined;
    try {
      const hub = opts.hub ?? (() => {
        ownedService = new LocalDevService({
          axHome: studioHome,
          userHome,
          hostId: resolveDefaultHostId(),
          readOnly: true,
          persistCache: false,
        });
        ownedHub = new DevHub({ local: ownedService, localLabel: resolveDefaultHostLabel() });
        return ownedHub;
      })();
      const listed = await hub.list({ limit: 500 });
      totalSessions = listed.sessions.length;
      for (const s of listed.sessions) bySource[s.source ?? 'studio'] = (bySource[s.source ?? 'studio'] ?? 0) + 1;
      totalRepos = listed.repos.length;
      sampleRepos = listed.repos.slice(0, 10).map((r) => r.path);
    } catch { /* non-fatal during onboarding probe */ }
    finally {
      // Stop any timers/pollers without calling runner.close(): DevRunner.close()
      // flushes its empty LiveTurnJournal and unlinks a live daemon's live-turns.json.
      ownedHub?.stopPollers();
      ownedService?.stopAgyQuotaPoller();
      ownedService?.runner.subsessions.close();
    }
  }

  return {
    ok: true,
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    hostname: resolveDefaultHostLabel(),
    hostId: resolveDefaultHostId(),
    studioHome,
    tools,
    sessions: { total: totalSessions, bySource },
    repos: { total: totalRepos, sample: sampleRepos },
    checkedAt: new Date().toISOString(),
  };
}
