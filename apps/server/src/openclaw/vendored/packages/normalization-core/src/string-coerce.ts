// Copied from OpenClaw packages/normalization-core/src/string-coerce.ts
// https://github.com/openclaw/openclaw at v2026.12.21, commit 65b513ad40242d1357f02104f3d2a30d1681f6d6.
// MIT License, Copyright (c) 2026 OpenClaw Foundation. Full text: THIRD_PARTY_NOTICES.md.
// Local changes: apps/server/src/openclaw/vendored/UPSTREAM.md.
function normalizeNullableString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function normalizeOptionalString(value: unknown): string | undefined {
  return normalizeNullableString(value) ?? undefined;
}

export function normalizeOptionalLowercaseString(value: unknown): string | undefined {
  return normalizeOptionalString(value)?.toLowerCase();
}

export function normalizeLowercaseStringOrEmpty(value: unknown): string {
  return normalizeOptionalLowercaseString(value) ?? "";
}
