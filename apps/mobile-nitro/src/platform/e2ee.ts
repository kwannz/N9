import { defaultE2eeRouter, type E2eePlatformHooks } from "@n9tools/client-runtime/e2ee";

import { platformFetch } from "./globals.ts";
import { t4Platform } from "./native.ts";

// T4Platform has no AES-GCM yet, so the runtime falls back to noble's.
export const hooks: E2eePlatformHooks = {
  randomBytes: (length) => new Uint8Array(t4Platform().randomBytes(length)),
};

/**
 * `fetch` for anything that may reach an environment: a pinned origin goes through its E2EE
 * tunnel (or fails), never out in the clear.
 */
export const environmentFetch: typeof platformFetch = defaultE2eeRouter.fetch(platformFetch);

export const isPinned = (url: string): boolean => defaultE2eeRouter.isPinned(url);
