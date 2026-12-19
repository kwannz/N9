// 职责：守住网关 402 → 充值页的全称性质：只有网关实例的 402 失败给出地址，且每个错误至多自动跳一次。
// 边界：纯函数与会话内集合；不打开浏览器。
// 不变量：每条 ∀ 性质都配非空 witness，避免前提不触发导致假绿。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { BERSERK_GATEWAY_ORIGIN } from "@n9tools/contracts";

import {
  claimPurchaseNavigation,
  gatewayPaymentActionFor,
  type GatewayInstanceAddresses,
  threadGatewayPaymentAction,
} from "./gatewayPurchase.ts";

const PURCHASE = `${BERSERK_GATEWAY_ORIGIN}/purchase`;
const KEYS = `${BERSERK_GATEWAY_ORIGIN}/console/keys`;
const QUOTA_ERROR = "402 API Key 配额不足（充值无法解除，请在控制台调整该 Key 配额或换用其他 Key）";
const purchaseUrlOf = (
  instanceId: string | null,
  error: string,
  instances?: GatewayInstanceAddresses,
) => {
  const action = gatewayPaymentActionFor(instanceId, error, instances);
  return action?.kind === "top_up" ? action.url : null;
};
const threadPurchaseUrl = (
  runtime: Parameters<typeof threadGatewayPaymentAction>[0],
  instances?: GatewayInstanceAddresses,
) => {
  const action = threadGatewayPaymentAction(runtime, instances);
  return action?.kind === "top_up" ? action.url : null;
};
const instanceArb = fc.oneof(
  fc.constantFrom("berserk-n9-1", "berserk-codex-0", "berserk-claude-7"),
  fc.constantFrom("noexp-n9-1", "noexp-claude-1", "noexp-codex-2"),
  fc.constantFrom("codex", "claudeAgent", "berserkish", "n9-berserk-1"),
);

describe("gatewayPaymentActionFor", () => {
  it("gives the purchase page only for a gateway instance's HTTP 402", () => {
    expect(purchaseUrlOf("berserk-n9-1", "API Error: 402 insufficient balance")).toBe(PURCHASE);
    expect(purchaseUrlOf("codex", "API Error: 402 insufficient balance")).toBeNull();
    // NOEXP keeps its own flow: a 402 there never jumps to a purchase page.
    expect(purchaseUrlOf("noexp-n9-1", "API Error: 402 insufficient balance")).toBeNull();
    expect(purchaseUrlOf("berserk-n9-1", "API Error: 500 upstream")).toBeNull();
    expect(purchaseUrlOf(null, "API Error: 402 insufficient balance")).toBeNull();
    fc.assert(
      fc.property(instanceArb, fc.string(), fc.boolean(), (instanceId, detail, is402) => {
        const error = is402 ? `HTTP 402 Payment Required ${detail}` : `HTTP 500 ${detail}`;
        const url = purchaseUrlOf(instanceId, error);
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
      expect(purchaseUrlOf(id, error, instances)).toBe(`${custom}/purchase`);
    }
    expect(
      threadPurchaseUrl(
        { providerInstanceId: "berserk-n9-1", lastError: error, status: "failed" },
        instances,
      ),
    ).toBe(`${custom}/purchase`);
    // An instance without a readable address falls back to the default gateway.
    expect(purchaseUrlOf("berserk-n9-2", error, instances)).toBe(PURCHASE);
    fc.assert(
      fc.property(
        fc.constantFrom("http", "https"),
        fc.stringMatching(/^[a-z][a-z0-9-]{0,20}(?:\.[a-z]{2,6}){1,2}$/u),
        fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
        fc.constantFrom("", "/v1", "/v1/"),
        (scheme, host, port, path) => {
          const origin = new URL(`${scheme}://${host}${port === undefined ? "" : `:${port}`}`)
            .origin;
          const url = purchaseUrlOf("berserk-n9-1", error, {
            "berserk-n9-1": { config: { baseUrl: `${origin}${path}` } },
          });
          expect(url).toBe(`${origin}/purchase`);
        },
      ),
    );
    // A stored address that is not http(s) never becomes the page that opens.
    for (const baseUrl of ["javascript:alert(1)", "file:///etc/passwd", "not a url", 42]) {
      expect(
        purchaseUrlOf("berserk-n9-1", error, { "berserk-n9-1": { config: { baseUrl } } }),
      ).toBe(PURCHASE);
    }
  });

  it("reads only failed runs", () => {
    const runtime = {
      providerInstanceId: "berserk-n9-1",
      lastError: "API Error: 402 insufficient balance",
    };
    expect(threadPurchaseUrl({ ...runtime, status: "failed" })).toBe(PURCHASE);
    for (const status of ["running", "completed", "idle", "interrupted"]) {
      expect(threadPurchaseUrl({ ...runtime, status })).toBeNull();
    }
    expect(threadPurchaseUrl(null)).toBeNull();
  });
});

describe("key quota 402", () => {
  it("points at the key page on the instance's address, never at the purchase page", () => {
    const custom = "https://custom-berserk.test:20898";
    expect(gatewayPaymentActionFor("berserk-n9-1", QUOTA_ERROR)).toEqual({
      kind: "raise_key_quota",
      url: KEYS,
    });
    expect(
      gatewayPaymentActionFor("berserk-claude-1", QUOTA_ERROR, {
        "berserk-claude-1": { environment: [{ name: "ANTHROPIC_BASE_URL", value: custom }] },
      }),
    ).toEqual({ kind: "raise_key_quota", url: `${custom}/console/keys` });
    expect(purchaseUrlOf("berserk-n9-1", QUOTA_ERROR)).toBeNull();
    expect(gatewayPaymentActionFor("noexp-n9-1", QUOTA_ERROR)).toBeNull();
    expect(
      threadGatewayPaymentAction({
        providerInstanceId: "berserk-n9-1",
        lastError: QUOTA_ERROR,
        status: "failed",
      }),
    ).toEqual({ kind: "raise_key_quota", url: KEYS });
    // The dataplane's two top-up codes keep opening the purchase page.
    for (const code of ["insufficient_balance", "account_in_debt"]) {
      const error = `API Error: 402 {"error":{"type":"insufficient_quota","code":"${code}"}}`;
      expect(gatewayPaymentActionFor("berserk-n9-1", error)).toEqual({
        kind: "top_up",
        url: PURCHASE,
      });
    }
  });

  it("∀ 402 body by error.code: only api_key_quota_exceeded avoids the purchase page", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("insufficient_balance", "account_in_debt", "api_key_quota_exceeded"),
        fc.string(),
        (code, detail) => {
          const error = `API Error: 402 {"error":{"type":"insufficient_quota","code":"${code}","message":${JSON.stringify(detail)}}}`;
          const action = gatewayPaymentActionFor("berserk-n9-1", error);
          expect(action?.kind).toBe(
            code === "api_key_quota_exceeded" ? "raise_key_quota" : "top_up",
          );
          // A key quota error never claims the automatic jump, whatever page is passed.
          if (code === "api_key_quota_exceeded") {
            expect(claimPurchaseNavigation(error, PURCHASE)).toBe(false);
            expect(claimPurchaseNavigation(error, action!.url)).toBe(false);
          }
        },
      ),
    );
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
