import { describe, expect, it } from "vite-plus/test";

import * as fc from "fast-check";

import {
  claimPurchaseNavigation,
  dismissThreadErrorBannerForSession,
  getThreadErrorBannerKey,
  getThreadErrorBannerMessage,
  isThreadErrorBannerDismissedForSession,
  shouldShowThreadErrorBanner,
} from "./ThreadErrorBanner";

describe("getThreadErrorBannerMessage", () => {
  it("extracts a readable nested message without trimming its whitespace", () => {
    const message =
      "  This model is not supported with a ChatGPT account.\nChoose another model.  ";
    const error = ` \n${JSON.stringify({ error: { message, code: "unsupported_model" } })}\t `;

    expect(getThreadErrorBannerMessage(error)).toBe(message);
  });
});

describe("ThreadErrorBanner", () => {
  it("reappears when a later run fails with the same error on the same thread", () => {
    const error = "Turn failed";
    const dismissedKey = getThreadErrorBannerKey("env:thread-c", error, "run-a");
    dismissThreadErrorBannerForSession(dismissedKey);
    const laterRunKey = getThreadErrorBannerKey("env:thread-c", error, "run-b");

    expect(isThreadErrorBannerDismissedForSession(dismissedKey)).toBe(true);
    expect(isThreadErrorBannerDismissedForSession(laterRunKey)).toBe(false);
    expect(
      shouldShowThreadErrorBanner(
        "env:thread-c",
        error,
        isThreadErrorBannerDismissedForSession(laterRunKey),
      ),
    ).toBe(true);
  });
});

describe("claimPurchaseNavigation", () => {
  const PURCHASE = "https://api.berserkapi.com:20898/purchase";
  it("jumps to the purchase page once per HTTP 402 error, never for other errors", () => {
    // Witness: the first 402 claims the jump, its repeat does not.
    expect(claimPurchaseNavigation("API Error: 402 insufficient balance", PURCHASE)).toBe(true);
    expect(claimPurchaseNavigation("API Error: 402 insufficient balance", PURCHASE)).toBe(false);
    expect(claimPurchaseNavigation("API Error: 402 insufficient balance", null)).toBe(false);
    expect(claimPurchaseNavigation("API Error: 500 upstream error", PURCHASE)).toBe(false);
    fc.assert(
      fc.property(fc.string(), fc.boolean(), (detail, gateway) => {
        const error = `402 Payment Required ${detail}`;
        const url = gateway ? PURCHASE : null;
        const first = claimPurchaseNavigation(error, url);
        expect(claimPurchaseNavigation(error, url)).toBe(false);
        if (!gateway) expect(first).toBe(false);
      }),
    );
  });
});
