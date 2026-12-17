/**
 * Antigravity kept alive through `agy acp` (Agent Client Protocol, JSON-RPC 2.0 over stdio).
 * Delegates all ACP protocol handling to the shared `AcpConnection` / `AcpTurnMapper` (`./acp.ts`).
 */
import { acpCommand, acpCwd, AcpConnection, acpMcpServer, AcpTurnMapper, extractAcpUsage } from './acp.js';
import type { AgentSpec } from './types.js';
import { spawnWire, type WireFactory } from './wire.js';

export { AcpTurnMapper, acpMcpServer, extractAcpUsage };

export class AgyConnection extends AcpConnection {
  override readonly vendor = 'agy' as const;

  constructor(spec: AgentSpec, factory: WireFactory = spawnWire) {
    super('agy', spec, factory);
  }
}

/** The command line of an agy run_command, decoded like the card shows it (agy may JSON-encode every argument). */
export function agyCommand(call: Record<string, unknown>): string {
  return acpCommand(call, 'agy');
}

/** The working directory of an agy run_command (`Cwd`), decoded the same way as `CommandLine`. */
export function agyCwd(call: Record<string, unknown>): string {
  return acpCwd(call, 'agy');
}
