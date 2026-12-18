// 职责：以属性测试固化 gatewayTopUpUrl：充值/注册链接跟随用户实际使用的网关地址。
// 边界：只测 contracts 纯函数，不触达网关或客户端。
// 不变量：合法 origin → 以该 origin 开头、以网关路径结尾；非法/缺省 → 恒为默认地址，且永不产出非 http(s) 链接。
import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";

import { GATEWAY_ACCOUNT_IDS, GATEWAY_ACCOUNTS, gatewayTopUpUrl } from "./noexp.ts";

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
      "https://api.berserkapi.com/orders",
    );
    expect(gatewayTopUpUrl("berserk")).toBe("https://api.berserkapi.com:20898/orders");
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
