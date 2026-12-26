import path from "node:path";
import { fileURLToPath } from "node:url";

export interface ServerConfig {
  host: string;
  port: number;
  meridianRoot: string;
  databasePath: string;
  lifecycleEnabled: boolean;
  pm2Bin: string;
  clientDistPath: string;
}

function booleanEnv(value: string | undefined, fallback = false): boolean {
  if (value === undefined) return fallback;
  if (value === "true") return true;
  if (value === "false") return false;
  throw new Error(`Expected true or false, received ${value}`);
}

function safeExecutable(value: string | undefined): string {
  const executable = value ?? path.join(path.dirname(process.execPath), "pm2");
  if (!/^(?:\/[A-Za-z0-9_.-]+)+$/.test(executable)) throw new Error("MERIDIAN_PM2_BIN must be an absolute executable path");
  return executable;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const port = Number(env.DASHBOARD_PORT ?? 3101);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("DASHBOARD_PORT must be a valid port");

  const moduleDir = path.dirname(fileURLToPath(import.meta.url));
  const compiled = path.basename(path.dirname(moduleDir)) === "dist";
  const sourceRoot = compiled ? "../../../.." : "../../..";
  const meridianRoot = path.resolve(env.MERIDIAN_ROOT ?? path.resolve(moduleDir, sourceRoot));
  return {
    host: env.DASHBOARD_HOST ?? "127.0.0.1",
    port,
    meridianRoot,
    databasePath: path.resolve(env.DASHBOARD_DB_PATH ?? path.resolve(moduleDir, compiled ? "../../data/read-model.sqlite" : "../data/read-model.sqlite")),
    lifecycleEnabled: booleanEnv(env.MERIDIAN_LIFECYCLE_ENABLED),
    pm2Bin: safeExecutable(env.MERIDIAN_PM2_BIN),
    clientDistPath: path.resolve(env.DASHBOARD_CLIENT_DIST ?? path.resolve(moduleDir, compiled ? "../../../client/dist" : "../../client/dist")),
  };
}
