import path from "node:path";

const SECRET_VALUE = /(?:[?&](?:api-?key|token)=)[^&\s]+|\b(?:Bearer\s+)?(?:sk|pk|hm|gmgn)_[A-Za-z0-9_-]{8,}\b/gi;
const URL_CREDENTIAL = /(https?:\/\/)([^\s/@:]+):([^\s/@]+)@/gi;

function sensitiveKey(key: string): boolean {
  const normalized = key.replace(/[^A-Za-z0-9]/g, "").toLowerCase();
  return normalized === "authorization" || normalized === "cookie" || normalized.endsWith("apikey") ||
    normalized.endsWith("privatekey") || normalized.endsWith("secret") || normalized.endsWith("password") ||
    normalized.endsWith("passphrase") || normalized.endsWith("token") || normalized.endsWith("chatid") ||
    normalized.endsWith("rpcurl");
}

export function redactText(value: string): string {
  return value
    .replace(URL_CREDENTIAL, "$1[REDACTED]@")
    .replace(SECRET_VALUE, (match) => {
      const separator = match.indexOf("=");
      return separator >= 0 ? `${match.slice(0, separator + 1)}[REDACTED]` : "[REDACTED]";
    });
}

/**
 * Recursively redact secrets.
 *
 * Cycle detection tracks only the current ancestor path. A previous
 * implementation kept every visited object in one set for the whole traversal,
 * which falsely reported *shared* references as `[CIRCULAR]` and silently
 * corrupted any DAG-shaped payload. True cycles are still caught, because a
 * cycle necessarily revisits one of its own ancestors.
 */
export function redact<T>(value: T, ancestors = new WeakSet<object>()): T {
  if (typeof value === "string") return redactText(value) as T;
  if (value === null || typeof value !== "object") return value;
  if (ancestors.has(value)) return "[CIRCULAR]" as T;
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return value.map((item) => redact(item, ancestors)) as T;
    const output: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = sensitiveKey(key) ? "[REDACTED]" : redact(item, ancestors);
    }
    return output as T;
  } finally {
    ancestors.delete(value);
  }
}

export function resolveInside(root: string, relativePath: string): string {
  if (path.isAbsolute(relativePath) || relativePath.includes("\0")) throw new Error("Invalid relative path");
  const normalizedRoot = path.resolve(root);
  const resolved = path.resolve(normalizedRoot, relativePath);
  if (resolved !== normalizedRoot && !resolved.startsWith(`${normalizedRoot}${path.sep}`)) {
    throw new Error("Path escapes allowed root");
  }
  return resolved;
}
