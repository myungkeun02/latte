import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AX_HEADLESS_MARKER, AX_AGY_WORKDIR_PREFIX } from '../dev-studio/headless.js';

export { AX_HEADLESS_MARKER, AX_AGY_WORKDIR_PREFIX };

export function resolveAgyBin(opts: { env?: NodeJS.ProcessEnv; exists?: (p: string) => boolean } = {}): string {
  const env = opts.env ?? process.env;
  const exists = opts.exists ?? fsSync.existsSync;
  if (env.AGY_BIN?.trim() && exists(env.AGY_BIN.trim())) return env.AGY_BIN.trim();
  const home = env.HOME ?? os.homedir();
  const candidates = [
    path.join(home, '.local', 'bin', 'agy'),
    '/opt/homebrew/bin/agy',
    '/usr/local/bin/agy',
  ];
  for (const c of candidates) {
    if (exists(c)) return c;
  }
  return 'agy';
}
