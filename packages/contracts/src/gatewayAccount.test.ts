// 职责：以属性测试固化 Berserk 网关纯函数：充值链接跟随网关地址并指向 /purchase、余额只显示一个数字、HTTP 402 识别。
// 边界：只测 contracts 纯函数，不触达网关或客户端。
// 不变量：合法 origin → 以该 origin 开头、以 /purchase 结尾；非法/缺省 → 恒为默认地址；余额两位小数可回读；402 只认独立 token。
import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";

import {
  formatGatewayBalance,
  GATEWAY_ACCOUNT_IDS,
  GATEWAY_ACCOUNTS,
  gatewayTopUpUrl,
  isGatewayPaymentRequired,
} from "./gatewayAccount.ts";

const gatewayArb = fc.constantFrom(...GATEWAY_ACCOUNT_IDS);
const hostArb = fc.stringMatching(/^[A-Za-z0-9][A-Za-z0-9.-]{0,30}$/u);
const validOriginArb = fc
  .tuple(
    fc.constantFrom("http", "https"),
    hostArb,
    fc.option(fc.integer({ min: 0, max: 99999 }), { nil: undefined }),
  )
  .map(([scheme, host, port]) => `${scheme}://${host}${port === undefined ? "" : `:${port}`}`);
const defaultUrl = (gateway: (typeof GATEWAY_ACCOUNT_IDS)[number]) =>
  `${GATEWAY_ACCOUNTS[gateway].origin}${GATEWAY_ACCOUNTS[gateway].topUpPath}`;

describe("gatewayTopUpUrl", () => {
  it("witness: follows the origin the user signed in with", () => {
    expect(gatewayTopUpUrl("berserk", "https://api.berserkapi.com")).toBe(
      "https://api.berserkapi.com/purchase",
    );
    expect(gatewayTopUpUrl("berserk")).toBe("https://api.berserkapi.com:20898/purchase");
  });

  it("joins any valid origin with the gateway's path", () => {
    fc.assert(
      fc.property(gatewayArb, validOriginArb, (gateway, origin) => {
        const url = gatewayTopUpUrl(gateway, origin);
        expect(url).toBe(`${origin}${GATEWAY_ACCOUNTS[gateway].topUpPath}`);
        expect(url.startsWith(origin)).toBe(true);
        expect(url.endsWith(GATEWAY_ACCOUNTS[gateway].topUpPath)).toBe(true);
      }),
    );
  });

  it("falls back to the default for any absent or invalid origin", () => {
    const invalidArb = fc.oneof(
      fc.constant(undefined),
      fc.constant(""),
      fc.constantFrom(
        "javascript:alert(1)",
        "data:text/html,x",
        "ftp://example.com",
        "https://user:pw@example.com",
        "https://example.com/path",
        "https://example.com?q=1",
        "//example.com",
      ),
      fc
        .string()
        .filter((value) => !/^\s*https?:\/\/[A-Za-z0-9.-]+(?::\d{1,5})?\/*\s*$/u.test(value)),
    );
    fc.assert(
      fc.property(gatewayArb, invalidArb, (gateway, origin) => {
        const url = gatewayTopUpUrl(gateway, origin);
        expect(url).toBe(defaultUrl(gateway));
        expect(/^https?:\/\//u.test(url)).toBe(true);
      }),
    );
  });
});

describe("formatGatewayBalance", () => {
  it("witness: a plain number with two decimals, no currency or grouping", () => {
    expect(formatGatewayBalance(12.5)).toBe("12.50");
    expect(formatGatewayBalance(1234567.891)).toBe("1234567.89");
    expect(formatGatewayBalance(-0.001)).toBe("0.00");
    expect(formatGatewayBalance(Number.NaN)).toBe("-");
  });

  it("∀ finite balance: digits only and reads back within half a cent", () => {
    fc.assert(
      fc.property(fc.double({ min: -1e12, max: 1e12, noNaN: true }), (balance) => {
        const text = formatGatewayBalance(balance);
        expect(text).toMatch(/^-?\d+\.\d{2}$/u);
        expect(Math.abs(Number(text) - balance)).toBeLessThanOrEqual(
          0.005 + 1e-9 * Math.abs(balance),
        );
        expect(text).not.toBe("-0.00");
      }),
      { numRuns: 500 },
    );
  });
});

describe("isGatewayPaymentRequired", () => {
  it("witness: recognises the shapes provider errors take", () => {
    for (const message of [
      'API Error: 402 {"code":402,"message":"余额不足"}',
      "402 status code (no body)",
      "HTTP 402 Payment Required",
      "Error: 402 Insufficient balance, pass max_tokens",
    ]) {
      expect(isGatewayPaymentRequired(message)).toBe(true);
    }
    for (const message of [
      "API Error: 500 upstream error",
      "status 4020",
      "processed 402 files",
      "version 1.402.3 error",
      "",
    ]) {
      expect(isGatewayPaymentRequired(message)).toBe(false);
    }
    expect(isGatewayPaymentRequired(null)).toBe(false);
  });

  it("∀ status other than 402 embedded the same way: never a payment error", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 599 }).filter((status) => status !== 402),
        fc.constantFrom("API Error: ", "HTTP ", "status "),
        (status, prefix) => {
          expect(isGatewayPaymentRequired(`${prefix}${status} Payment Required`)).toBe(false);
          expect(isGatewayPaymentRequired(`${prefix}402 Payment Required`)).toBe(true);
        },
      ),
    );
  });

  it("∀ digits glued to 402: never a payment error", () => {
    fc.assert(
      fc.property(fc.nat({ max: 9 }), fc.boolean(), (digit, before) => {
        const token = before ? `${digit}402` : `402${digit}`;
        expect(isGatewayPaymentRequired(`API Error: ${token} status`)).toBe(false);
      }),
    );
  });
});
