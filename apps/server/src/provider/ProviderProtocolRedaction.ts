/**
 * Recursive credential-redaction boundary for provider protocol logs.
 * Keeps the payload shape useful for troubleshooting while replacing secrets.
 */
const REDACTED = "[REDACTED]";

const SECRET_VALUE_PATTERN =
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{6,}\b|\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_-]{6,}\b|\bxox[baprs]-[A-Za-z0-9_-]{6,}\b/gu;
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=%:-]+/giu;
const BASIC_PATTERN = /\bBasic\s+[A-Za-z0-9+/=_-]+/giu;
const URL_USERINFO_PATTERN = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/@]+)@/giu;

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
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      return JSON.stringify(redactValue(JSON.parse(trimmed), new WeakSet<object>()));
    } catch {
      // Not valid JSON: fall through to credential patterns below.
    }
  }
  let redacted = value;
  redacted = redacted.replace(BEARER_PATTERN, REDACTED);
  redacted = redacted.replace(BASIC_PATTERN, REDACTED);
  redacted = redacted.replace(
    URL_USERINFO_PATTERN,
    (_match: string, scheme: string) => `${scheme}${REDACTED}@`,
  );
  SECRET_VALUE_PATTERN.lastIndex = 0;
  redacted = redacted.replace(SECRET_VALUE_PATTERN, REDACTED);
  return redacted;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function redactHeaderMap(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactHeaderMap);
  if (!isRecord(value)) return REDACTED;
  const result: Record<string, unknown> = {};
  for (const name of Object.keys(value)) {
    defineOwnDataProperty(result, redactString(name), REDACTED);
  }
  return result;
}

function redactKeyedValue(key: string, nested: unknown, ancestors: WeakSet<object>): unknown {
  const normalized = normalizeKey(key);
  if (isSensitiveProviderProtocolKey(key)) return REDACTED;
  if (normalized === "headers" || normalized === "httpheaders") {
    return redactHeaderMap(nested);
  }
  if (normalized === "env") return redactEnvMap(nested, ancestors);
  return redactValue(nested, ancestors);
}

function redactEnvMap(value: unknown, ancestors: WeakSet<object>): unknown {
  if (Array.isArray(value)) return value.map((entry) => redactValue(entry, ancestors));
  if (!isRecord(value)) return redactValue(value, ancestors);
  if (ancestors.has(value)) return REDACTED;
  ancestors.add(value);
  try {
    const result: Record<string, unknown> = {};
    for (const [name, nested] of Object.entries(value)) {
      defineOwnDataProperty(result, name, redactKeyedValue(name, nested, ancestors));
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

function redactValue(value: unknown, ancestors: WeakSet<object>): unknown {
  if (typeof value === "string") return redactString(value);
  if (value instanceof Date) return value;
  if (value instanceof Error) {
    if (ancestors.has(value)) return REDACTED;
    ancestors.add(value);
    try {
      const result: Record<string, unknown> = {};
      defineOwnDataProperty(result, "name", redactString(value.name));
      defineOwnDataProperty(result, "message", redactString(value.message));
      if (typeof value.stack === "string") {
        defineOwnDataProperty(result, "stack", redactString(value.stack));
      }
      if ("cause" in value) {
        defineOwnDataProperty(result, "cause", redactValue(Reflect.get(value, "cause"), ancestors));
      }
      const aggregateErrors = Reflect.get(value, "errors");
      if (Array.isArray(aggregateErrors)) {
        defineOwnDataProperty(result, "errors", redactValue(aggregateErrors, ancestors));
      }
      for (const [name, nested] of Object.entries(value)) {
        if (name === "name" || name === "message" || name === "stack" || name === "cause") continue;
        if (name === "errors" && Object.hasOwn(result, "errors")) continue;
        defineOwnDataProperty(result, name, redactKeyedValue(name, nested, ancestors));
      }
      return result;
    } finally {
      ancestors.delete(value);
    }
  }
  if (Array.isArray(value)) {
    if (ancestors.has(value)) return REDACTED;
    ancestors.add(value);
    try {
      return value.map((entry) => redactValue(entry, ancestors));
    } finally {
      ancestors.delete(value);
    }
  }
  if (value instanceof Map) {
    if (ancestors.has(value)) return REDACTED;
    ancestors.add(value);
    try {
      const entries: Array<[unknown, unknown]> = [];
      const objectResult: Record<string, unknown> = {};
      let allStringKeys = true;
      for (const [key, nested] of value) {
        const redactedKey =
          typeof key === "string" ? redactString(key) : redactValue(key, ancestors);
        const redactedValue =
          typeof key === "string"
            ? redactKeyedValue(key, nested, ancestors)
            : redactValue(nested, ancestors);
        entries.push([redactedKey, redactedValue]);
        if (
          typeof redactedKey !== "string" ||
          redactedKey === "__proto__" ||
          Object.hasOwn(objectResult, redactedKey)
        ) {
          allStringKeys = false;
        } else {
          defineOwnDataProperty(objectResult, redactedKey, redactedValue);
        }
      }
      return allStringKeys ? objectResult : entries;
    } finally {
      ancestors.delete(value);
    }
  }
  if (value instanceof Set) {
    if (ancestors.has(value)) return REDACTED;
    ancestors.add(value);
    try {
      return [...value].map((entry) => redactValue(entry, ancestors));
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
      defineOwnDataProperty(result, key, redactKeyedValue(key, nested, ancestors));
    }
    return result;
  } finally {
    ancestors.delete(value);
  }
}

export function redactProviderProtocolValue(value: unknown): unknown {
  return redactValue(value, new WeakSet<object>());
}
