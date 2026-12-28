import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildGithubErrorIssueUrl,
  dismissThreadErrorBannerForSession,
  claimPurchasePageForFailure,
  getThreadErrorBannerKey,
  getThreadErrorBannerMessage,
  isThreadErrorBannerDismissedForSession,
  redactErrorForGithubIssue,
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

describe("buildGithubErrorIssueUrl", () => {
  it("opens the purchase page once per failed run", () => {
    const error = "API Error: 402 insufficient balance";
    const first = getThreadErrorBannerKey("env:thread", error, "run-1");
    const second = getThreadErrorBannerKey("env:thread", error, "run-2");
    expect([first, first, second, second, first].map(claimPurchasePageForFailure)).toEqual([
      true,
      false,
      true,
      false,
      false,
    ]);
  });

  it("redacts secrets and bounds URL length for arbitrary errors", () => {
    const sampleSecret = "sk-test1234567890abcdef";
    const sampleBearer = "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig";
    const sampleUrl = buildGithubErrorIssueUrl({
      error: `401 failed with ${sampleSecret} and ${sampleBearer}`,
      errorClass: "provider_error",
      errorCode: "auth_failed",
    });
    expect(sampleUrl.startsWith("https://github.com/kwannz/N9/issues/new?")).toBe(true);
    expect(sampleUrl).not.toContain(sampleSecret);
    expect(sampleUrl).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(decodeURIComponent(sampleUrl)).toContain("[REDACTED]");

    fc.assert(
      fc.property(
        fc.stringMatching(/^[A-Za-z0-9_-]{10,24}$/),
        fc.string({ minLength: 0, maxLength: 4000 }),
        (secretBody, padding) => {
          const secret = `sk-${secretBody}`;
          const raw = `Error ${padding} ${secret} Bearer ${secretBody}`;
          expect(redactErrorForGithubIssue(raw)).not.toContain(secret);
          const url = buildGithubErrorIssueUrl({ error: raw, errorClass: "provider_error" });
          expect(url.startsWith("https://github.com/kwannz/N9/issues/new?")).toBe(true);
          expect(url).not.toContain(secret);
          expect(url.length).toBeLessThanOrEqual(8192);
        },
      ),
    );
  });
});
