import { execFile } from "node:child_process";
import path from "node:path";
import os from "node:os";
import { unavailableRuntime, type RuntimeStatus } from "./status.js";

export type LifecycleAction = "start" | "stop" | "restart";
export type CommandRunner = (action: LifecycleAction | "status") => Promise<unknown>;

export class LifecycleController {
  private busy = false;
  private readonly runner: CommandRunner;

  constructor(private readonly enabled: boolean, root: string, pm2Bin: string, runner?: CommandRunner) {
    this.runner = runner ?? ((action) => new Promise((resolve, reject) => {
      // The helper returns allowlisted metadata, never PM2's environment-bearing registry.
      execFile(process.execPath, [path.join(root, "scripts/pm2-control.cjs"), action], {
        cwd: root, timeout: action === "status" ? 5_000 : 75_000, maxBuffer: 64 * 1024,
        env: { HOME: os.homedir(), PM2_HOME: path.join(os.homedir(), ".pm2"),
          PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, MERIDIAN_PM2_BIN: pm2Bin },
      }, (error, stdout, stderr) => {
        if (error) {
          let statusCode = 503;
          try { const failure = JSON.parse(stderr); if ([400, 409, 503].includes(failure.statusCode)) statusCode = failure.statusCode; } catch {}
          reject(Object.assign(new Error(statusCode === 409 ? "PM2 process ownership or state conflicts with this action." : "PM2 operation failed; refresh status before retrying."), { statusCode }));
        } else {
          try { resolve(JSON.parse(stdout)); } catch { reject(new Error("Invalid PM2 response")); }
        }
      });
    }));
  }

  status() {
    return { enabled: this.enabled, configured: true, provider: "pm2" as const,
      reason: !this.enabled ? "Lifecycle control is disabled." : this.busy ? "A lifecycle operation is in progress." : null };
  }

  async runtime(): Promise<RuntimeStatus> {
    try { return await this.runner("status") as RuntimeStatus; } catch { return unavailableRuntime(); }
  }

  async execute(action: LifecycleAction): Promise<{ action: LifecycleAction; runtime: RuntimeStatus }> {
    if (!["start", "stop", "restart"].includes(action)) throw Object.assign(new Error("Lifecycle action is not allowlisted"), { statusCode: 400 });
    if (!this.enabled) throw Object.assign(new Error("Lifecycle control is disabled"), { statusCode: 403 });
    if (this.busy) throw Object.assign(new Error("A lifecycle operation is in progress"), { statusCode: 409 });
    this.busy = true;
    try { return await this.runner(action) as { action: LifecycleAction; runtime: RuntimeStatus }; }
    finally { this.busy = false; }
  }
}
