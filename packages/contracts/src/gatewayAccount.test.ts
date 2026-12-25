// 职责：以属性测试固化两个网关（NOEXP、Berserk）的纯函数：充值链接跟随网关地址、额度条、余额只显示一个数字、HTTP 402 识别，以及旧名兼容。
// 边界：只测 contracts 纯函数与 schema，不触达网关或客户端。
// 不变量：合法 origin → 以该 origin 开头、以网关路径结尾；非法/缺省 → 恒为默认地址；Berserk 只显示余额数字、NOEXP 有 $2 低余额线；402 只认独立 token。
import { describe, expect, it } from "vite-plus/test";
import * as fc from "fast-check";

import * as Schema from "effect/Schema";

import {
  BERSERK_API_ORIGIN,
  BERSERK_GATEWAY_ORIGIN,
  BERSERK_RETIRED_ORIGINS,
  berserkSiteOrigin,
  withCurrentBerserkOrigin,
} from "./berserkOrigin.ts";
import {
  formatGatewayBalance,
  GATEWAY_SECOND_FACTOR_PATTERN,
  GATEWAY_ACCOUNT_IDS,
  GATEWAY_ACCOUNTS,
  GatewayLoginError,
  gatewayOfInstanceId,
  gatewayQuotaFraction,
  gatewayKeyAddress,
  gatewayKeysUrl,
  gatewaySiteOrigin,
  gatewaySiteUrl,
  gatewayTopUpUrl,
  GatewayLoginInput,
  isGatewayKeyQuotaExceeded,
  isGatewayPaymentRequired,
  NoexpLoginError,
  NoexpStatusResult,
  parseGatewayAddress,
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
    expect(BERSERK_GATEWAY_ORIGIN).toBe("https://platform.berserkapi.com");
    expect(gatewayTopUpUrl("berserk", "https://custom-berserk.test")).toBe(
      "https://custom-berserk.test/purchase",
    );
    expect(gatewayTopUpUrl("berserk")).toBe(`${BERSERK_GATEWAY_ORIGIN}/purchase`);
    expect(gatewayTopUpUrl("noexp")).toBe("https://ai.noexp.net/");
    expect(gatewayTopUpUrl("noexp", "https://mirror.noexp.test")).toBe(
      "https://mirror.noexp.test/",
    );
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

describe("gatewayKeyAddress", () => {
  it("witness: a Berserk key goes to the API host, while account pages stay on the site", () => {
    expect(gatewayKeyAddress("berserk")).toBe("https://api.berserkapi.com/v1");
    expect(gatewayKeyAddress("berserk", BERSERK_GATEWAY_ORIGIN)).toBe(
      "https://api.berserkapi.com/v1",
    );
    expect(gatewayKeyAddress("berserk", "https://custom-berserk.test")).toBe(
      "https://custom-berserk.test/v1",
    );
    expect(gatewayKeyAddress("noexp")).toBe("https://ai.noexp.net");
    expect(gatewaySiteOrigin("berserk", "https://api.berserkapi.com")).toBe(BERSERK_GATEWAY_ORIGIN);
  });

  it("∀ gateway and address: what the field shows parses back to an origin the wire accepts", () => {
    fc.assert(
      fc.property(
        gatewayArb,
        fc.option(validOriginArb, { nil: undefined }),
        fc.constantFrom("", "/", "//"),
        (gateway, origin, slashes) => {
          const shown = gatewayKeyAddress(gateway, origin);
          const parsed = parseGatewayAddress(` ${shown}${slashes} `);
          expect(parsed).toBeDefined();
          expect(gatewayKeyAddress(gateway, parsed)).toBe(shown);
        },
      ),
    );
  });

  it("∀ origin: accepts it bare or with /v1, and refuses any other path", () => {
    fc.assert(
      fc.property(
        validOriginArb,
        fc.constantFrom("/v2", "/v1/models", "/v1?x=1", "/api", "/v1/v1"),
        (origin, path) => {
          expect(parseGatewayAddress(origin)).toBe(origin);
          expect(parseGatewayAddress(`${origin}/v1`)).toBe(origin);
          expect(parseGatewayAddress(`${origin}${path}`)).toBeUndefined();
        },
      ),
    );
  });
});

describe("withCurrentBerserkOrigin", () => {
  const retiredArb = fc.constantFrom(...BERSERK_RETIRED_ORIGINS);
  const pathArb = fc.constantFrom("", "/", "/v1", "/v1/chat/completions", "/purchase?from=n9");

  it("witness: a saved retired address moves to the current one and keeps its path", () => {
    expect(BERSERK_RETIRED_ORIGINS).not.toContain(BERSERK_GATEWAY_ORIGIN);
    expect(withCurrentBerserkOrigin("https://test-platform.berserkapi.com/v1")).toBe(
      "https://platform.berserkapi.com/v1",
    );
    expect(withCurrentBerserkOrigin(" HTTPS://35-220-233-163.SSLIP.IO ")).toBe(
      "https://platform.berserkapi.com",
    );
    expect(gatewayTopUpUrl("berserk", "https://test-platform.berserkapi.com")).toBe(
      "https://platform.berserkapi.com/purchase",
    );
    expect(gatewayKeysUrl("berserk", "https://35-220-233-163.sslip.io/")).toBe(
      "https://platform.berserkapi.com/console/keys",
    );
  });

  it("∀ retired address and path: lands on the current origin, and a second pass changes nothing", () => {
    fc.assert(
      fc.property(retiredArb, pathArb, (retired, path) => {
        const moved = withCurrentBerserkOrigin(`${retired}${path}`);
        expect(moved).toBe(`${BERSERK_GATEWAY_ORIGIN}${path}`);
        expect(withCurrentBerserkOrigin(moved)).toBe(moved);
      }),
    );
  });

  it("∀ other address, look-alike hosts included: returned untouched", () => {
    const lookAlikeArb = fc
      .tuple(retiredArb, fc.constantFrom(".evil.test", ":8443", "x", "-old.example", "@evil.test"))
      .map(([retired, suffix]) => `${retired}${suffix}/v1`);
    fc.assert(
      fc.property(fc.oneof(lookAlikeArb, validOriginArb, fc.string()), (url) => {
        fc.pre(
          !BERSERK_RETIRED_ORIGINS.some((retired) => {
            const lower = url.trim().toLowerCase();
            return lower === retired || lower.startsWith(`${retired}/`);
          }),
        );
        expect(withCurrentBerserkOrigin(url)).toBe(url);
      }),
    );
  });
});

describe("berserkSiteOrigin", () => {
  it("witness: the API-only host has its pages on the gateway origin; model requests keep it", () => {
    expect(berserkSiteOrigin(BERSERK_API_ORIGIN)).toBe(BERSERK_GATEWAY_ORIGIN);
    expect(berserkSiteOrigin("https://API.berserkapi.com")).toBe(BERSERK_GATEWAY_ORIGIN);
    expect(withCurrentBerserkOrigin(`${BERSERK_API_ORIGIN}/v1`)).toBe(`${BERSERK_API_ORIGIN}/v1`);
    expect(gatewayTopUpUrl("berserk", BERSERK_API_ORIGIN)).toBe(
      `${BERSERK_GATEWAY_ORIGIN}/purchase`,
    );
    expect(gatewayKeysUrl("berserk", BERSERK_API_ORIGIN)).toBe(
      `${BERSERK_GATEWAY_ORIGIN}/console/keys`,
    );
    expect(gatewaySiteUrl("berserk", "/forgot-password", BERSERK_API_ORIGIN)).toBe(
      `${BERSERK_GATEWAY_ORIGIN}/forgot-password`,
    );
    expect(gatewaySiteUrl("berserk", "/register", "https://custom-berserk.test")).toBe(
      "https://custom-berserk.test/register",
    );
    expect(gatewaySiteUrl("noexp", "/register")).toBe("https://ai.noexp.net/register");
  });

  it("∀ origin: only the API-only host and retired addresses move, and the result is stable", () => {
    const knownArb = fc.constantFrom(BERSERK_API_ORIGIN, ...BERSERK_RETIRED_ORIGINS);
    fc.assert(
      fc.property(fc.oneof(knownArb, validOriginArb), (origin) => {
        const site = berserkSiteOrigin(origin);
        const moves =
          origin === BERSERK_API_ORIGIN || BERSERK_RETIRED_ORIGINS.includes(origin.toLowerCase());
        expect(site).toBe(moves ? BERSERK_GATEWAY_ORIGIN : origin);
        expect(berserkSiteOrigin(site)).toBe(site);
      }),
    );
  });
});

describe("gatewayKeysUrl", () => {
  it("witness: Berserk's console key page on the signed-in address; NOEXP has none", () => {
    expect(gatewayKeysUrl("berserk")).toBe(`${BERSERK_GATEWAY_ORIGIN}/console/keys`);
    expect(gatewayKeysUrl("berserk", "https://custom-berserk.test:8443/")).toBe(
      "https://custom-berserk.test:8443/console/keys",
    );
    expect(gatewayKeysUrl("berserk", "javascript:alert(1)")).toBe(
      `${BERSERK_GATEWAY_ORIGIN}/console/keys`,
    );
    expect(gatewayKeysUrl("noexp")).toBeNull();
  });

  it("∀ origin: shares the top-up page's address, only the path differs", () => {
    fc.assert(
      fc.property(fc.oneof(validOriginArb, fc.string()), (origin) => {
        const topUp = gatewayTopUpUrl("berserk", origin);
        expect(gatewayKeysUrl("berserk", origin)).toBe(
          `${topUp.slice(0, -"/purchase".length)}/console/keys`,
        );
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
      // rust/dataplane proxy.rs 402 messages as the OpenAI SDK prints them (`<status> <message>`).
      "402 余额不足：本次需预留 ¥0.0400000000（当前可用 ¥0.0100000000）",
      "402 账户存在欠款，请先充值",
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

describe("isGatewayKeyQuotaExceeded", () => {
  // rust/dataplane proxy.rs `payment_required` bodies, as each provider surfaces them.
  const QUOTA_MESSAGE = "API Key 配额不足（充值无法解除，请在控制台调整该 Key 配额或换用其他 Key）";
  // The dataplane's wording since it started naming the remaining quota (seen on the live stack).
  const QUOTA_MESSAGE_NOW =
    "该 API Key 的额度不足：剩余 ¥0.0000000001，本次需预留 ¥0.000262。充值无法解除，请传入较小的 max_tokens，或在控制台新建 Key";
  const quotaErrors = [
    `402 ${QUOTA_MESSAGE}`,
    `402 ${QUOTA_MESSAGE_NOW}`,
    `API Error: 402 {"error":{"message":"${QUOTA_MESSAGE}","type":"insufficient_quota","code":"api_key_quota_exceeded","quota":"1","quota_used":"1","required":"0.04","unit":"CNY"}}`,
    'unexpected status 402 Payment Required: {"error":{"code":"api_key_quota_exceeded"}}',
  ];
  const topUpErrors = [
    "402 余额不足：本次需预留 ¥0.04（当前可用 ¥0.01）",
    "402 账户存在欠款 ¥1.5，请先充值",
    'API Error: 402 {"error":{"message":"账户存在欠款 ¥1.5，请先充值","type":"insufficient_quota","code":"account_in_debt","debt":"1.5","unit":"CNY"}}',
    'API Error: 402 {"error":{"type":"insufficient_quota","code":"insufficient_balance","balance":"0","required":"0.04","unit":"CNY"}}',
  ];

  it("witness: a key quota 402 is still a 402, but not one a top-up fixes", () => {
    for (const error of quotaErrors) {
      expect(isGatewayPaymentRequired(error)).toBe(true);
      expect(isGatewayKeyQuotaExceeded(error)).toBe(true);
    }
    for (const error of topUpErrors) {
      expect(isGatewayPaymentRequired(error)).toBe(true);
      expect(isGatewayKeyQuotaExceeded(error)).toBe(false);
    }
    // Without the 402 the quota words alone are not a payment error.
    expect(isGatewayKeyQuotaExceeded("500 api_key_quota_exceeded")).toBe(false);
    expect(isGatewayKeyQuotaExceeded(null)).toBe(false);
  });

  it("∀ error: a key quota error is always a payment error", () => {
    fc.assert(
      fc.property(
        fc.oneof(fc.constantFrom(...quotaErrors, ...topUpErrors), fc.string()),
        fc.string(),
        (error, suffix) => {
          const message = `${error}${suffix}`;
          if (isGatewayKeyQuotaExceeded(message)) {
            expect(isGatewayPaymentRequired(message)).toBe(true);
          }
        },
      ),
    );
  });
});

describe("GATEWAY_SECOND_FACTOR_PATTERN", () => {
  const decode = Schema.decodeUnknownOption(GatewayLoginInput);
  const login = (totpCode: string) =>
    decode({ gateway: "berserk", email: "a@b.test", password: "pw", tempToken: "t", totpCode });

  it("witness: TOTP and controlplane recovery codes pass, anything else is refused", () => {
    for (const code of ["123456", "abcde-fghjk", "ABCDEFGHJK", "a2c4e-6g8j9"]) {
      expect(GATEWAY_SECOND_FACTOR_PATTERN.test(code)).toBe(true);
      expect(login(code)._tag).toBe("Some");
    }
    for (const code of ["12345", "1234567", "abcde-fghj", "abcde--fghjk", " 123456", ""]) {
      expect(GATEWAY_SECOND_FACTOR_PATTERN.test(code)).toBe(false);
      expect(login(code)._tag).toBe("None");
    }
  });

  it("∀ generated recovery code (rust/controlplane recovery.rs alphabet): accepted with or without the dash", () => {
    const alphabet = [..."abcdefghjkmnpqrstuvwxyz23456789"];
    fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...alphabet), { minLength: 10, maxLength: 10 }),
        fc.boolean(),
        fc.boolean(),
        (chars, dash, upper) => {
          const raw = chars.join("");
          const code = dash ? `${raw.slice(0, 5)}-${raw.slice(5)}` : raw;
          expect(GATEWAY_SECOND_FACTOR_PATTERN.test(upper ? code.toUpperCase() : code)).toBe(true);
        },
      ),
    );
  });
});

describe("dual gateways", () => {
  it("keeps NOEXP and Berserk side by side with their own money rules", () => {
    expect([...GATEWAY_ACCOUNT_IDS].sort()).toEqual(["berserk", "noexp"]);
    expect(GATEWAY_ACCOUNTS.noexp).toMatchObject({
      origin: "https://ai.noexp.net",
      currency: "USD",
      lowBalance: 2,
      balanceOnly: false,
      topUpOnPaymentRequired: false,
    });
    expect(GATEWAY_ACCOUNTS.berserk).toMatchObject({
      origin: BERSERK_GATEWAY_ORIGIN,
      currency: "CNY",
      lowBalance: null,
      balanceOnly: true,
      topUpOnPaymentRequired: true,
      textGenerationModel: "deepseek-flash",
    });
    expect(gatewayOfInstanceId("noexp-claude-1")).toBe("noexp");
    expect(gatewayOfInstanceId("berserk-n9-1")).toBe("berserk");
    expect(gatewayOfInstanceId("codex")).toBeUndefined();
  });

  it("draws a quota bar only for a gateway with a low-balance line", () => {
    expect(gatewayQuotaFraction("noexp", 5)).toBe(0.5);
    fc.assert(
      fc.property(fc.double({ min: -1e6, max: 1e6, noNaN: true }), (balance) => {
        expect(gatewayQuotaFraction("berserk", balance)).toBeNull();
        const fraction = gatewayQuotaFraction("noexp", balance);
        expect(fraction).not.toBeNull();
        expect(fraction!).toBeGreaterThanOrEqual(0);
        expect(fraction!).toBeLessThanOrEqual(1);
      }),
    );
  });

  it("speaks the pre-rename wire: one error class tagged NoexpLoginError, old status shape", () => {
    expect(NoexpLoginError).toBe(GatewayLoginError);
    expect(new GatewayLoginError({ reason: "gateway_error", message: "x" })._tag).toBe(
      "NoexpLoginError",
    );
    // A status from a client built before the rename still decodes, for either gateway.
    const decode = Schema.decodeUnknownSync(NoexpStatusResult);
    for (const [currency, lowBalance, monthSpend] of [
      ["USD", true, 0.25],
      ["CNY", false, null],
    ] as const) {
      expect(
        decode({
          account: {
            balance: 1.5,
            currency,
            lowBalance,
            monthSpend,
            groups: [
              { groupId: 1, label: "G", instanceIds: [], state: "active", monthSpend: null },
            ],
            fetchedAt: "2026-12-19T00:00:00.000Z",
          },
        }).account?.currency,
      ).toBe(currency);
    }
  });
});
