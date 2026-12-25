// 职责：验证桌面端 SSH 运行时参数解析对 N9_RELEASE_BASE_URL 与 N9CODE_RELEASE_BASE_URL 的优先级及 fail-closed 透传。
// 边界：只测纯解析函数 resolveDesktopSshCliRunner，mock electron 避免启动原生壳。
// 不变量：显式非空 N9_RELEASE_BASE_URL 必胜过 N9CODE_RELEASE_BASE_URL；非受信值不得被吞掉或回退默认值。
import * as fc from "fast-check";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import type * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { resolveDesktopSshCliRunner } from "./DesktopSshEnvironment.ts";

function makeEnvironment(overrides: { readonly isDevelopment?: boolean } = {}) {
  return {
    appVersion: "1.2.3",
    stateDir: "/tmp/n9-state",
    isDevelopment: overrides.isDevelopment ?? false,
    devRemoteN9ServerEntryPath: Option.some("/repo/apps/server/src/bin.ts"),
    path: { join: (...segments: ReadonlyArray<string>) => segments.join("/") },
  } as unknown as DesktopEnvironment.DesktopEnvironment["Service"];
}

describe("resolveDesktopSshCliRunner", () => {
  it("prefers dev remote entry script in development mode", () => {
    const runner = resolveDesktopSshCliRunner(makeEnvironment({ isDevelopment: true }), {
      N9_RELEASE_BASE_URL: "https://download.berserkapi.com",
    });
    expect(runner.nodeScriptPath).toBe("/repo/apps/server/src/bin.ts");
    expect(runner.releaseBaseUrl).toBeUndefined();
  });

  it("preserves N9_RELEASE_BASE_URL precedence including untrusted values for fail-closed validation", () => {
    const candidates = fc.constantFrom<string | undefined>(
      undefined,
      "",
      "   ",
      "https://download.berserkapi.com",
      "https://berserkapi.com/n9/",
      "http://evil.example/n9",
      "https://github.com/evil/N9/releases",
    );
    const witnesses = {
      aliasWon: 0,
      aliasBlankCleared: 0,
      untrustedAliasKept: 0,
      primaryUsed: 0,
      omitted: 0,
    };
    fc.assert(
      fc.property(candidates, candidates, (alias, primary) => {
        const runner = resolveDesktopSshCliRunner(makeEnvironment(), {
          N9_RELEASE_BASE_URL: alias,
          N9CODE_RELEASE_BASE_URL: primary,
        });
        expect(runner.archiveVersion).toBe("1.2.3");
        expect(runner.archiveCacheDir).toBe("/tmp/n9-state/ssh-runtime-archives");
        const primaryTrimmed = primary?.trim() || "";
        if (alias !== undefined) {
          const aliasTrimmed = alias.trim();
          if (aliasTrimmed !== "") {
            expect(runner.releaseBaseUrl).toBe(aliasTrimmed);
            witnesses.aliasWon += 1;
            if (aliasTrimmed.startsWith("http://evil") || aliasTrimmed.includes("/evil/")) {
              witnesses.untrustedAliasKept += 1;
            }
          } else {
            expect("releaseBaseUrl" in runner).toBe(false);
            if (primaryTrimmed !== "") witnesses.aliasBlankCleared += 1;
            else witnesses.omitted += 1;
          }
        } else if (primaryTrimmed !== "") {
          expect(runner.releaseBaseUrl).toBe(primaryTrimmed);
          witnesses.primaryUsed += 1;
        } else {
          expect("releaseBaseUrl" in runner).toBe(false);
          witnesses.omitted += 1;
        }
      }),
      { numRuns: 150 },
    );
    expect(witnesses.aliasWon).toBeGreaterThan(0);
    expect(witnesses.aliasBlankCleared).toBeGreaterThan(0);
    expect(witnesses.untrustedAliasKept).toBeGreaterThan(0);
    expect(witnesses.primaryUsed).toBeGreaterThan(0);
    expect(witnesses.omitted).toBeGreaterThan(0);
  });
});
