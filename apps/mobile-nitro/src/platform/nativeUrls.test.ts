import { defaultE2eeRouter } from "@t4tools/client-runtime/e2ee";
import { encodeHostKeyParam } from "@t4tools/shared/remoteE2ee/tunnel";
import * as fc from "fast-check";
import { afterAll, describe, expect, it } from "@effect/vitest";

import {
  isPinnedAccess,
  isPinnedUrl,
  isPinnedWebViewSource,
  nativeUrl,
  nativeUrls,
} from "./nativeUrls.ts";

const PINNED = "http://pinned.test:3773";
const OPEN = "http://open.test:3773";
defaultE2eeRouter.pin(PINNED, encodeHostKeyParam(new Uint8Array(32).fill(7)));
afterAll(() => defaultE2eeRouter.syncSaved([]));

const path = fc.webPath();
const pinnedUrl = fc.oneof(
  path.map((p) => `${PINNED}${p}`),
  path.map((p) => `ws://pinned.test:3773${p}`),
);

describe("native URL guards", () => {
  it("never hand native code a URL on a pinned origin", () => {
    fc.assert(
      fc.property(pinnedUrl, fc.array(path.map((p) => `${OPEN}${p}`)), (url, open) => {
        expect(isPinnedUrl(url)).toBe(true);
        expect(nativeUrl(url)).toBe("");
        expect(nativeUrls([...open, url])).toEqual(open);
        expect(isPinnedWebViewSource({ url })).toBe(true);
        expect(isPinnedWebViewSource({ baseURL: url })).toBe(true);
      }),
    );
  });

  it("leave other origins and non-web URLs alone", () => {
    for (const url of [`${OPEN}/a.png`, "about:blank", "data:image/png;base64,AA==", ""]) {
      expect(nativeUrl(url)).toBe(url);
    }
    expect(isPinnedWebViewSource({ baseURL: "about:blank" })).toBe(false);
    expect(isPinnedAccess({ httpBase: `${OPEN}/api`, wsBase: "ws://open.test:3773/ws" })).toBe(
      false,
    );
    expect(isPinnedAccess({ httpBase: `${OPEN}/api`, wsBase: "ws://pinned.test:3773/ws" })).toBe(
      true,
    );
  });
});
