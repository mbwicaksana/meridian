import fs from "node:fs";
import { redact, redactText, resolveInside } from "./security.js";

const JSON_RESOURCES = {
  configuration: ["user-config.json", "gmgn-config.json"],
  state: ["state.json"],
  "signal-weights": ["signal-weights.json"],
} as const;

export type JsonResource = keyof typeof JSON_RESOURCES;

export function readJson(root: string, relativePath: string): unknown {
  return JSON.parse(fs.readFileSync(resolveInside(root, relativePath), "utf8"));
}

export function readResource(root: string, resource: JsonResource): unknown {
  const files = JSON_RESOURCES[resource];
  const values = Object.fromEntries(files.map((file) => [file, redact(readJson(root, file))]));
  return files.length === 1 ? values[files[0]] : values;
}

export function listSlice(value: unknown, key: string, limit: number, offset: number): { items: unknown[]; total: number; limit: number; offset: number } {
  const candidate = value && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined;
  const list = Array.isArray(candidate) ? candidate : [];
  return { items: redact(list.slice(offset, offset + limit)), total: list.length, limit, offset };
}

export function readTail(filePath: string, maxLines: number, maxBytes = 512_000): string[] {
  const fd = fs.openSync(filePath, "r");
  try {
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    fs.readSync(fd, buffer, 0, length, size - length);
    let text = buffer.toString("utf8");
    if (size > length) text = text.slice(text.indexOf("\n") + 1);
    return text.split(/\r?\n/).filter(Boolean).slice(-maxLines).map(redactText);
  } finally {
    fs.closeSync(fd);
  }
}

export function datedLog(root: string, kind: "agent" | "actions", date?: string): string | null {
  if (date && !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error("Invalid log date");
  const prefix = `${kind}-`;
  const suffix = kind === "agent" ? ".log" : ".jsonl";
  const logsDir = resolveInside(root, "logs");
  if (date) {
    const candidate = resolveInside(logsDir, `${prefix}${date}${suffix}`);
    return fs.existsSync(candidate) ? candidate : null;
  }
  const names = fs.readdirSync(logsDir).filter((name) => name.startsWith(prefix) && name.endsWith(suffix)).sort();
  return names.length ? resolveInside(logsDir, names[names.length - 1]) : null;
}
