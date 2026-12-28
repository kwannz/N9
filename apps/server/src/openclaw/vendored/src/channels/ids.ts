// Copied from OpenClaw src/channels/ids.ts
// https://github.com/openclaw/openclaw at v2026.12.21, commit 65b513ad40242d1357f02104f3d2a30d1681f6d6.
// MIT License, Copyright (c) 2026 OpenClaw Foundation. Full text: THIRD_PARTY_NOTICES.md.
// Local changes: apps/server/src/openclaw/vendored/UPSTREAM.md.
import { normalizeOptionalLowercaseString } from "../../packages/normalization-core/src/string-coerce.ts";
import { GENERATED_BUNDLED_CHANNEL_IDS } from "./bundled-channel-ids.generated.ts";

export function findChatChannelLabel(raw?: string | null): string | undefined {
  const normalized = normalizeOptionalLowercaseString(raw);
  if (!normalized) {
    return undefined;
  }
  return GENERATED_BUNDLED_CHANNEL_IDS.find(
    (entry) => entry.channelId === normalized || entry.aliases?.includes(normalized),
  )?.label;
}
