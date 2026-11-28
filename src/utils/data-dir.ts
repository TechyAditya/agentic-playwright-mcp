/**
 * Shared runtime data paths for agentic-playwright-mcp.
 *
 * Storing daemon lock/log files and persisted refs inside the data directory
 * keeps separate MCP processes coordinated even when a host overrides TMPDIR
 * per run. Tests isolate state with APMCP_DATA_DIR.
 */

import os from "node:os";
import path from "node:path";

export function getDataDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  const override = env.APMCP_DATA_DIR?.trim();
  if (override) {
    return path.resolve(override);
  }
  return path.join(homeDir, ".agentic-playwright-mcp");
}

export function getDaemonLockFile(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  return path.join(getDataDir(env, homeDir), "daemon.lock");
}

export function getDaemonLogFile(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  return path.join(getDataDir(env, homeDir), "daemon.log");
}

export function getRefsStoreDir(
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  return path.join(getDataDir(env, homeDir), "refs");
}
