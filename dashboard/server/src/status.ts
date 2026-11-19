export interface RuntimeStatus {
  running: boolean | null;
  pid: number | null;
  source: "pm2";
  state: string;
  managed: boolean;
  restarts: number | null;
  started_at: number | null;
  warning: string | null;
}

export function unavailableRuntime(): RuntimeStatus {
  return { running: null, pid: null, source: "pm2", state: "unknown", managed: false,
    restarts: null, started_at: null, warning: "PM2 runtime status is unavailable; controls are disabled." };
}
