// 职责：验证 githubIssueReport 的脱敏规则、URL 长度硬上限、环境元数据自动采集、有界错误缓存与全局监听引用计数。
// 边界与依赖：仅导入 vite-plus/test、fast-check 与被测模块；临时全局桩在 try/finally 中还原，零模块模拟与生命周期钩子。
// 核心不变量：所有全称属性均配套非空 Witness 用例，确保脱敏、pathname 截断、去重与 <= 8192 长度上限无空真通过。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  buildGithubDiagnosticsIssueUrl,
  buildGithubErrorIssueUrl,
  getRecentRuntimeErrors,
  GITHUB_ISSUES_NEW_URL,
  installRecentRuntimeErrorCapture,
  MAX_RECENT_ERRORS,
  recordRecentRuntimeError,
  redactErrorForGithubIssue,
  resetRecentRuntimeErrorsForTest,
} from "./githubIssueReport";

function withGlobalProperty(
  key: "window" | "navigator" | "document",
  value: unknown,
  run: () => void,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, key);
  Object.defineProperty(globalThis, key, {
    value,
    configurable: true,
    writable: true,
  });
  try {
    run();
  } finally {
    if (descriptor === undefined) {
      Reflect.deleteProperty(globalThis, key);
    } else {
      Object.defineProperty(globalThis, key, descriptor);
    }
  }
}

const secretBodyArb = fc.stringMatching(/^[A-Za-z0-9_-]{10,24}$/);
const homeUserArb = fc.stringMatching(/^[A-Za-z][A-Za-z0-9._-]{2,16}$/);
const secretKeyNameArb = fc.constantFrom(
  "api_key",
  "api-key",
  "apikey",
  "token",
  "secret",
  "password",
);

describe("redactErrorForGithubIssue", () => {
  it("redacts keys, bearer tokens, kv secrets, and home usernames idempotently", () => {
    const raw = [
      "sk-test1234567890abcdef",
      "Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig",
      "api_key=alpha_secret",
      '{"token": "beta_secret", "password":"gamma_secret"}',
      "secret: delta_secret;",
      "/Users/alice.dev/repo/file.ts",
      "/home/bob_user/.config/n9",
      "C:\\Users\\carol-win\\app\\index.ts",
      '{"win":"C:\\\\Users\\\\dave_json\\\\app"}',
      "c:/users/eve/work",
    ].join("\n");

    const redacted = redactErrorForGithubIssue(raw);
    for (const leaked of [
      "sk-test1234567890abcdef",
      "eyJhbGciOiJIUzI1NiJ9",
      "alpha_secret",
      "beta_secret",
      "gamma_secret",
      "delta_secret",
      "alice.dev",
      "bob_user",
      "carol-win",
      "dave_json",
      "eve",
    ]) {
      expect(redacted).not.toContain(leaked);
    }
    expect(redacted).toContain("Bearer [REDACTED]");
    expect(redacted).toContain("/Users/[REDACTED]/repo/file.ts");
    expect(redacted).toContain("/home/[REDACTED]/.config/n9");
    expect(redacted).toContain("C:\\Users\\[REDACTED]\\app\\index.ts");
    expect(redacted).toContain("C:\\\\Users\\\\[REDACTED]\\\\app");
    expect(redacted).toContain("c:/users/[REDACTED]/work");
    expect(redactErrorForGithubIssue(redacted)).toBe(redacted);
  });

  it("strips generated secrets and home directory usernames for arbitrary payloads", () => {
    fc.assert(
      fc.property(
        secretBodyArb,
        secretBodyArb,
        secretKeyNameArb,
        homeUserArb,
        fc.string({ minLength: 0, maxLength: 600 }),
        (skBody, kvValue, keyName, userName, padding) => {
          const skSecret = `sk-${skBody}`;
          const bearerToken = `tok.${skBody}.sig`;
          const raw = [
            padding,
            skSecret,
            `Bearer ${bearerToken}`,
            `${keyName}=${kvValue}`,
            `/Users/${userName}/project`,
            `/home/${userName}/project`,
            `C:\\Users\\${userName}\\project`,
          ].join(" ");
          const redacted = redactErrorForGithubIssue(raw);
          expect(redacted).not.toContain(skSecret);
          expect(redacted).not.toContain(bearerToken);
          expect(redacted).not.toContain(kvValue);
          expect(redacted).not.toContain(`/Users/${userName}`);
          expect(redacted).not.toContain(`/home/${userName}`);
          expect(redacted).not.toContain(`C:\\Users\\${userName}`);
          expect(redacted).toContain("[REDACTED]");
        },
      ),
    );
  });
});

describe("buildGithubErrorIssueUrl", () => {
  it("extracts JSON summaries, redacts secrets, and bounds encoded URL length", () => {
    const sample = buildGithubErrorIssueUrl({
      error: JSON.stringify({
        error: {
          message:
            "Auth failed at /Users/alice/app with sk-test1234567890abcdef and Bearer secret.tok",
        },
      }),
      errorClass: "provider_error",
      errorCode: "auth_failed",
    });
    expect(sample.startsWith(`${GITHUB_ISSUES_NEW_URL}?`)).toBe(true);
    expect(sample).not.toContain("sk-test1234567890abcdef");
    expect(sample).not.toContain("secret.tok");
    expect(sample).not.toContain("alice");
    expect(sample.length).toBeLessThanOrEqual(8192);
    const decoded = new URL(sample).searchParams.get("body") ?? "";
    expect(decoded).toContain("- Diagnosis: `auth_failed`");
    expect(decoded).toContain("- Version:");
    expect(decoded).toContain("- Runtime:");
    expect(decoded).toContain("- Platform:");

    fc.assert(
      fc.property(
        secretBodyArb,
        homeUserArb,
        fc.constantFrom("你", "%", "🚀", "a"),
        fc.integer({ min: 0, max: 3000 }),
        (secretBody, userName, fillChar, repeatCount) => {
          const skSecret = `sk-${secretBody}`;
          const raw = `${skSecret} /Users/${userName}/repo ${fillChar.repeat(repeatCount)}`;
          const url = buildGithubErrorIssueUrl({ error: raw, errorClass: "provider_error" });
          expect(url.startsWith(`${GITHUB_ISSUES_NEW_URL}?`)).toBe(true);
          expect(url).not.toContain(skSecret);
          expect(url).not.toContain(`/Users/${userName}`);
          expect(url.length).toBeLessThanOrEqual(8192);
        },
      ),
    );
  });
});

describe("buildGithubDiagnosticsIssueUrl", () => {
  it("auto-collects safe defaults without query or hash and formats sections", () => {
    resetRecentRuntimeErrorsForTest();
    recordRecentRuntimeError("boom with sk-recent1234567890 at /home/bob/index.ts");

    withGlobalProperty(
      "window",
      {
        desktopBridge: {},
        location: {
          pathname: "/threads/thread-1",
          search: "?token=super_query_secret",
          hash: "#access_token=super_hash_secret",
        },
      },
      () => {
        withGlobalProperty("document", { documentElement: { lang: "zh-CN" } }, () => {
          withGlobalProperty("navigator", { userAgent: "N9Test/1.0", language: "en-US" }, () => {
            const url = buildGithubDiagnosticsIssueUrl({
              source: "sidebar",
              error: "Request failed with token=body_secret",
              serverVersion: "0.4.0",
              serverPlatform: "darwin-arm64",
              currentVersion: "0.4.1",
            });
            expect(url.startsWith(`${GITHUB_ISSUES_NEW_URL}?`)).toBe(true);
            expect(url.length).toBeLessThanOrEqual(8192);
            expect(url).not.toContain("super_query_secret");
            expect(url).not.toContain("super_hash_secret");
            expect(url).not.toContain("body_secret");
            expect(url).not.toContain("sk-recent1234567890");
            expect(url).not.toContain("bob");

            const body = new URL(url).searchParams.get("body") ?? "";
            expect(body).toContain("## Summary");
            expect(body).toContain("## Environment");
            expect(body).toContain("- Version: `0.4.1`");
            expect(body).toContain("- Runtime: `Desktop`");
            expect(body).toContain("- Platform: `N9Test/1.0`");
            expect(body).toContain("- Server version: `0.4.0`");
            expect(body).toContain("- Server platform: `darwin-arm64`");
            expect(body).toContain("- Route: `/threads/thread-1`");
            expect(body).toContain("- Locale: `zh-CN`");
            expect(body).toContain("- Source: `sidebar`");
            expect(body).toContain("## Error");
            expect(body).toContain("## Recent Errors");
            expect(body).toContain("/home/[REDACTED]/index.ts");
          });
        });
      },
    );
    resetRecentRuntimeErrorsForTest();
  });

  it("strips route query/hash secrets and keeps URL <= 8192 with core metadata", () => {
    fc.assert(
      fc.property(
        fc.stringMatching(/^\/[a-z0-9/_-]{1,24}$/),
        secretBodyArb,
        secretBodyArb,
        homeUserArb,
        fc.constantFrom("desktop" as const, "web" as const),
        fc.constantFrom("你", "%", "a"),
        fc.integer({ min: 0, max: 2500 }),
        (routeBase, querySecret, hashSecret, userName, runtime, fillChar, repeatCount) => {
          const url = buildGithubDiagnosticsIssueUrl({
            source: "diagnostics",
            currentVersion: "1.2.3",
            runtime,
            userAgent: "Mozilla/5.0 Test",
            routePath: `${routeBase}?token=${querySecret}#secret=${hashSecret}`,
            error: `err /Users/${userName}/file ${fillChar.repeat(repeatCount)}`,
            recentErrors: [`rec ${fillChar.repeat(repeatCount)} sk-${querySecret}`],
          });
          expect(url.startsWith(`${GITHUB_ISSUES_NEW_URL}?`)).toBe(true);
          expect(url.length).toBeLessThanOrEqual(8192);
          expect(url).not.toContain(querySecret);
          expect(url).not.toContain(hashSecret);
          expect(url).not.toContain(`/Users/${userName}`);

          const body = new URL(url).searchParams.get("body") ?? "";
          expect(body).toContain("- Version: `1.2.3`");
          expect(body).toContain(`- Runtime: \`${runtime === "desktop" ? "Desktop" : "Web"}\``);
          expect(body).toContain("- Platform: `Mozilla/5.0 Test`");
          expect(body).toContain("- Route: `");
        },
      ),
    );
  });
});

describe("recent runtime error ring buffer and capture", () => {
  it("redacts before clipping, dedupes consecutively, caps at 5, and copies output", () => {
    resetRecentRuntimeErrorsForTest();
    const longPrefix = "x".repeat(492);
    const tailSecret = "sk-boundary1234567890";
    recordRecentRuntimeError(`${longPrefix} ${tailSecret}`);
    recordRecentRuntimeError(`${longPrefix} ${tailSecret}`);
    recordRecentRuntimeError("   ");
    recordRecentRuntimeError("err-1");
    recordRecentRuntimeError("err-2");
    recordRecentRuntimeError("err-1");
    recordRecentRuntimeError("err-3");
    recordRecentRuntimeError("err-4");
    recordRecentRuntimeError("err-5");

    const snapshot = getRecentRuntimeErrors();
    expect(snapshot).toEqual(["err-2", "err-1", "err-3", "err-4", "err-5"]);
    expect(snapshot.length).toBe(MAX_RECENT_ERRORS);
    const mutableSnapshot = snapshot as string[];
    mutableSnapshot.push("external-mutation");
    expect(getRecentRuntimeErrors()).toEqual(["err-2", "err-1", "err-3", "err-4", "err-5"]);

    resetRecentRuntimeErrorsForTest();
    recordRecentRuntimeError(`${longPrefix} ${tailSecret}`);
    const first = getRecentRuntimeErrors()[0] ?? "";
    expect(first).not.toContain(tailSecret);
    expect(first).toContain("…(truncated)");

    resetRecentRuntimeErrorsForTest();
    fc.assert(
      fc.property(
        fc.array(fc.tuple(secretBodyArb, fc.string({ minLength: 0, maxLength: 120 })), {
          minLength: 1,
          maxLength: 30,
        }),
        (entries) => {
          resetRecentRuntimeErrorsForTest();
          for (const [secretBody, text] of entries) {
            recordRecentRuntimeError(`${text} sk-${secretBody}`);
          }
          const recorded = getRecentRuntimeErrors();
          expect(recorded.length).toBeLessThanOrEqual(MAX_RECENT_ERRORS);
          for (let i = 1; i < recorded.length; i += 1) {
            expect(recorded[i]).not.toBe(recorded[i - 1]);
          }
          for (const [secretBody] of entries) {
            for (const item of recorded) {
              expect(item).not.toContain(`sk-${secretBody}`);
            }
          }
        },
      ),
    );
    resetRecentRuntimeErrorsForTest();
  });

  it("ref-counts window error and unhandledrejection listeners idempotently", () => {
    resetRecentRuntimeErrorsForTest();
    const listeners = new Map<string, Set<EventListener>>();
    const fakeWindow = {
      addEventListener(type: string, listener: EventListener) {
        const set = listeners.get(type) ?? new Set<EventListener>();
        set.add(listener);
        listeners.set(type, set);
      },
      removeEventListener(type: string, listener: EventListener) {
        listeners.get(type)?.delete(listener);
      },
    };
    const emit = (type: string, event: Event) => {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    };

    withGlobalProperty("window", fakeWindow, () => {
      const disposeA = installRecentRuntimeErrorCapture();
      const disposeB = installRecentRuntimeErrorCapture();
      expect(listeners.get("error")?.size).toBe(1);
      expect(listeners.get("unhandledrejection")?.size).toBe(1);

      emit("error", { message: "boom sk-listener1234567890" } as unknown as Event);
      emit("unhandledrejection", {
        reason: new Error("reject /Users/alice/app"),
      } as unknown as Event);
      expect(getRecentRuntimeErrors()).toEqual([
        "boom [REDACTED]",
        "Error: reject /Users/[REDACTED]/app",
      ]);

      disposeA();
      disposeA();
      expect(listeners.get("error")?.size).toBe(1);
      expect(listeners.get("unhandledrejection")?.size).toBe(1);

      disposeB();
      expect(listeners.get("error")?.size).toBe(0);
      expect(listeners.get("unhandledrejection")?.size).toBe(0);
    });
    resetRecentRuntimeErrorsForTest();
  });
});
