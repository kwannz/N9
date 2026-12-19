// 职责：守住网关 402 → 充值页的全称性质：只有网关实例的 402 失败给出地址，且每个错误至多自动跳一次。
// 边界：纯函数与会话内集合；不打开浏览器。
// 不变量：每条 ∀ 性质都配非空 witness，避免前提不触发导致假绿。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  claimPurchaseNavigation,
  gatewayPurchaseUrlFor,
  threadGatewayPurchaseUrl,
} from "./gatewayPurchase.ts";

const PURCHASE = "https://api.berserkapi.com/purchase";
const instanceArb = fc.oneof(
  fc.constantFrom("berserk-n9-1", "berserk-codex-0", "berserk-claude-7"),
  fc.constantFrom("noexp-n9-1", "noexp-claude-1", "noexp-codex-2"),
  fc.constantFrom("codex", "claudeAgent", "berserkish", "n9-berserk-1"),
);

describe("gatewayPurchaseUrlFor", () => {
  it("gives the purchase page only for a gateway instance's HTTP 402", () => {
    expect(gatewayPurchaseUrlFor("berserk-n9-1", "API Error: 402 insufficient balance")).toBe(
      PURCHASE,
    );
    expect(gatewayPurchaseUrlFor("codex", "API Error: 402 insufficient balance")).toBeNull();
    // NOEXP keeps its own flow: a 402 there never jumps to a purchase page.
    expect(gatewayPurchaseUrlFor("noexp-n9-1", "API Error: 402 insufficient balance")).toBeNull();
    expect(gatewayPurchaseUrlFor("berserk-n9-1", "API Error: 500 upstream")).toBeNull();
    expect(gatewayPurchaseUrlFor(null, "API Error: 402 insufficient balance")).toBeNull();
    fc.assert(
      fc.property(instanceArb, fc.string(), fc.boolean(), (instanceId, detail, is402) => {
        const error = is402 ? `HTTP 402 Payment Required ${detail}` : `HTTP 500 ${detail}`;
        const url = gatewayPurchaseUrlFor(instanceId, error);
        if (url !== null) {
          expect(instanceId.startsWith("berserk-")).toBe(true);
          expect(url).toBe(PURCHASE);
        }
        if (!instanceId.startsWith("berserk-")) expect(url).toBeNull();
      }),
    );
  });

  it("reads only failed runs", () => {
    const runtime = {
      providerInstanceId: "berserk-n9-1",
      lastError: "API Error: 402 insufficient balance",
    };
    expect(threadGatewayPurchaseUrl({ ...runtime, status: "failed" })).toBe(PURCHASE);
    for (const status of ["running", "completed", "idle", "interrupted"]) {
      expect(threadGatewayPurchaseUrl({ ...runtime, status })).toBeNull();
    }
    expect(threadGatewayPurchaseUrl(null)).toBeNull();
  });
});

describe("claimPurchaseNavigation", () => {
  it("jumps to the purchase page once per HTTP 402 error, never for other errors", () => {
    // Witness: the first 402 claims the jump, its repeat does not.
    expect(claimPurchaseNavigation("API Error: 402 insufficient balance", PURCHASE)).toBe(true);
    expect(claimPurchaseNavigation("API Error: 402 insufficient balance", PURCHASE)).toBe(false);
    expect(claimPurchaseNavigation("API Error: 402 other", null)).toBe(false);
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
