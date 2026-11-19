import fs from "node:fs";
import path from "node:path";

export class HistoricalExtrema {
  private mtime = -1;
  private positions: Record<string, Record<string, unknown>> = {};

  constructor(private readonly filePath: string) {}

  get(position: string): Record<string, unknown> {
    try {
      const mtime = fs.statSync(this.filePath).mtimeMs;
      if (mtime !== this.mtime) {
        const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as { positions?: Record<string, Record<string, unknown>> };
        this.positions = parsed.positions && typeof parsed.positions === "object" ? parsed.positions : {};
        this.mtime = mtime;
      }
    } catch {
      this.positions = {};
      this.mtime = -1;
    }
    return this.positions[position] ?? {};
  }
}

export function historicalExtremaPath(meridianRoot: string): string {
  return path.join(meridianRoot, "trade-history", "historical-extrema.json");
}
