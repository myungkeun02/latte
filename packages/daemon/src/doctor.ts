/**
 * CLI Environment Detector (`ax-devstudio doctor`):
 * Probes installed coding agent CLIs (`claude`, `codex`, `agy`, `opencode`, `gemini`, `gh`, `git`),
 * login readiness, and discoverable local sessions & repos — returning structured JSON for Mac app onboarding.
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
  sessions: {
    total: number;
    bySource: Record<string, number>;
  };
  repos: {
    total: number;
    sample: string[];
  };
  checkedAt: string;
}

function findInPath(name: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  const userHome = env.HOME ?? os.homedir();
  const extra = [
    path.join(userHome, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  const dirs = [...extra, ...(env.PATH ?? '').split(path.delimiter)].filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, name);
    try {
      if (fsSync.statSync(candidate).isFile()) return candidate;
    } catch {
      /* continue */
    }
  }
  return undefined;
}

async function probeVersion(bin: string, args: string[], exec: Exec): Promise<{ installed: boolean; version?: string }> {
  const res = await exec(bin, args, { timeoutMs: 3_000, maxOutputChars: 2048 }).catch(() => ({
    code: -1,
    stdout: '',
    stderr: '',
    timedOut: false,
  }));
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
} = {}): Promise<DoctorReport> {
  const env = opts.env ?? process.env;
  const userHome = opts.userHome ?? env.HOME ?? os.homedir();
  const studioHome = resolveStudioHome(opts.axHome, env);
  const exec = opts.exec ?? defaultExec;

  const claudeBin = resolveClaudeBin();
  const codexBin = resolveCodexBin();
  const agyBin = resolveAgyBin({ env });
  const opencodeBin = findInPath('opencode', env) ?? 'opencode';
  const geminiBin = findInPath('gemini', env) ?? 'gemini';
  const ghBin = findInPath('gh', env) ?? 'gh';
  const gitBin = findInPath('git', env) ?? 'git';

  const [claudeV, codexV, agyV, opencodeV, geminiV, ghV, gitV, agyLoggedIn] = await Promise.all([
    probeVersion(claudeBin, ['--version'], exec),
    probeVersion(codexBin, ['--version'], exec),
    probeVersion(agyBin, ['--version'], exec),
    probeVersion(opencodeBin, ['--version'], exec),
    probeVersion(geminiBin, ['--version'], exec),
    probeVersion(ghBin, ['--version'], exec),
    probeVersion(gitBin, ['--version'], exec),
    hasAgyCredentials(userHome),
  ]);

  const codexLoggedIn = hasCodexLogin(userHome, env);

  const tools: DoctorToolStatus[] = [
    { name: 'claude', bin: claudeBin, ...claudeV },
    { name: 'codex', bin: codexBin, ...codexV, loggedIn: codexLoggedIn },
    { name: 'agy', bin: agyBin, ...agyV, loggedIn: agyLoggedIn },
    { name: 'opencode', bin: opencodeBin, ...opencodeV },
    { name: 'gemini', bin: geminiBin, ...geminiV },
    { name: 'gh', bin: ghBin, ...ghV },
    { name: 'git', bin: gitBin, ...gitV },
  ];

  const bySource: Record<string, number> = {};
  let totalSessions = 0;
  let totalRepos = 0;
  let sampleRepos: string[] = [];

  if (opts.scanSessions !== false) {
    try {
      const hostId = resolveDefaultHostId();
      const service = new LocalDevService({ axHome: studioHome, userHome, hostId });
      const hub = new DevHub({ local: service, localLabel: resolveDefaultHostLabel() });
      const listed = await hub.list({ limit: 500 });
      totalSessions = listed.sessions.length;
      for (const s of listed.sessions) {
        const src = s.source ?? 'studio';
        bySource[src] = (bySource[src] ?? 0) + 1;
      }
      totalRepos = listed.repos.length;
      sampleRepos = listed.repos.slice(0, 10).map((r) => r.path);
    } catch {
      /* non-fatal during onboarding probe */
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
    sessions: {
      total: totalSessions,
      bySource,
    },
    repos: {
      total: totalRepos,
      sample: sampleRepos,
    },
    checkedAt: new Date().toISOString(),
  };
}
