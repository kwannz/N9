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

  it("opens the purchase page on the address the failing instance signed in with", () => {
    const custom = "https://custom-berserk.test:20898";
    const error = "402 账户存在欠款，请先充值";
    // Witness: how each instance kind stores its gateway address (`gatewayInstances.ts`).
    const instances = {
      "berserk-n9-1": { config: { baseUrl: `${custom}/v1`, protocol: "openai-chat" } },
      "berserk-claude-1": {
        environment: [{ name: "ANTHROPIC_BASE_URL", value: custom }],
        config: {},
      },
      "berserk-codex-1": { environment: [{ name: "OPENAI_BASE_URL", value: `${custom}/v1` }] },
    };
    for (const id of Object.keys(instances)) {
      expect(gatewayPurchaseUrlFor(id, error, instances)).toBe(`${custom}/purchase`);
    }
    expect(
      threadGatewayPurchaseUrl(
        { providerInstanceId: "berserk-n9-1", lastError: error, status: "failed" },
        instances,
      ),
    ).toBe(`${custom}/purchase`);
    // An instance without a readable address falls back to the default gateway.
    expect(gatewayPurchaseUrlFor("berserk-n9-2", error, instances)).toBe(PURCHASE);
    fc.assert(
      fc.property(
        fc.constantFrom("http", "https"),
        fc.stringMatching(/^[a-z][a-z0-9-]{0,20}(?:\.[a-z]{2,6}){1,2}$/u),
        fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
        fc.constantFrom("", "/v1", "/v1/"),
        (scheme, host, port, path) => {
          const origin = new URL(`${scheme}://${host}${port === undefined ? "" : `:${port}`}`)
            .origin;
          const url = gatewayPurchaseUrlFor("berserk-n9-1", error, {
            "berserk-n9-1": { config: { baseUrl: `${origin}${path}` } },
          });
          expect(url).toBe(`${origin}/purchase`);
        },
      ),
    );
    // A stored address that is not http(s) never becomes the page that opens.
    for (const baseUrl of ["javascript:alert(1)", "file:///etc/passwd", "not a url", 42]) {
      expect(
        gatewayPurchaseUrlFor("berserk-n9-1", error, { "berserk-n9-1": { config: { baseUrl } } }),
      ).toBe(PURCHASE);
    }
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
