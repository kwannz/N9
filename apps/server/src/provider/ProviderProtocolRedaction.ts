/**
 * Recursive credential-redaction boundary for provider protocol logs.
 * Keeps the payload shape useful for troubleshooting while replacing secrets.
 */
const REDACTED = "[REDACTED]";

const SECRET_VALUE_PATTERN =
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b|\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_-]{6,}\b|\bxox[baprs]-[A-Za-z0-9_-]{6,}\b/gu;

function normalizeKey(key: string): string {
  return key.replace(/[^A-Za-z0-9]/gu, "").toLowerCase();
}

function isSensitiveProviderProtocolKey(key: string): boolean {
  const normalized = normalizeKey(key);
  if (normalized.length === 0) return false;
  return (
    normalized.includes("authorization") ||
    normalized.includes("cookie") ||
    normalized.includes("credential") ||
    normalized.includes("secret") ||
    normalized.includes("password") ||
    normalized.includes("passwd") ||
    normalized.includes("privatekey") ||
    normalized.includes("apikey") ||
    normalized === "token" ||
    normalized.endsWith("token") ||
    normalized.endsWith("bearer")
  );
}

function redactString(value: string): string {
  const trimmed = value.trim();
  if (/^Bearer\s+/iu.test(trimmed)) return REDACTED;
  if (/\bBearer\s+/iu.test(value)) {
    return value.replace(/\bBearer\s+[^\s"',}]+/giu, `Bearer ${REDACTED}`);
  }
  if (SECRET_VALUE_PATTERN.test(value)) {
    SECRET_VALUE_PATTERN.lastIndex = 0;
    return value.replace(SECRET_VALUE_PATTERN, REDACTED);
  }
  SECRET_VALUE_PATTERN.lastIndex = 0;
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.stringify(redactValue(JSON.parse(trimmed), new WeakSet()));
    } catch {
      return value;
    }
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function redactHeaderMap(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactHeaderMap);
  if (!isRecord(value)) return REDACTED;
  return Object.fromEntries(Object.keys(value).map((name) => [name, REDACTED]));
}

function redactEnvMap(value: unknown, ancestors: WeakSet<object>): unknown {
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, ancestors));
  if (!isRecord(value)) return redactValue(value, ancestors);
  if (ancestors.has(value)) return REDACTED;
  ancestors.add(value);
  try {
    return Object.fromEntries(
      Object.entries(value).map(([name, nested]) => [
        name,
        isSensitiveProviderProtocolKey(name) ? REDACTED : redactValue(nested, ancestors),
      ]),
    );
  } finally {
    ancestors.delete(value);
  }
}

function redactValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return REDACTED;
    ancestors.add(value);
    try {
      return value.map((entry) => redactValue(entry, ancestors));
    } finally {
      ancestors.delete(value);
    }
  }
  if (!isRecord(value)) return value;
  if (ancestors.has(value)) return REDACTED;
  ancestors.add(value);
  try {
    const result: Record<string, unknown> = {};
    for (const [key, nested] of Object.entries(value)) {
      const normalized = normalizeKey(key);
      if (isSensitiveProviderProtocolKey(key)) {
        result[key] = REDACTED;
      } else if (normalized === "headers" || normalized === "httpheaders") {
        result[key] = redactHeaderMap(nested);
      } else if (normalized === "env") {
        result[key] = redactEnvMap(nested, ancestors);
      } else {
        result[key] = redactValue(nested, ancestors);
      }
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

export function redactProviderProtocolValue(value: unknown): unknown {
  return redactValue(value, new WeakSet<object>());
}
