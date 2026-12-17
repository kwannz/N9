// 职责：守住「卡片显示的网关地址」与「服务端不带地址时实际使用的网关」出自同一纯函数。
// 边界：纯函数性质测试；不触设置存储与网络。
// 不变量：只有 berserk-t4 的 baseUrl 形如 `<规范 origin>/v1` 时才算已保存地址，否则为 undefined（调用方回落默认网关）。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  BERSERK_HARNESS_INSTANCE_ID,
  berserkSavedGatewayOrigin,
  normalizeBerserkGatewayOrigin,
} from "./berserk.ts";
import { ProviderDriverKind, type ProviderInstanceConfig } from "./providerInstance.ts";

// Sign-out only disables the instance, so the saved address must survive `enabled: false`.
const harness = (baseUrl: unknown, enabled: boolean): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make("t4"),
  enabled,
  config: { protocol: "openai-chat", baseUrl },
});

const originArb = fc
  .tuple(
    fc.constantFrom("https", "http"),
    fc.constantFrom("35.220.233.163", "gw.example", "localhost", "127.0.0.1", "api.test"),
    fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
  )
  .map(([scheme, host, port]) => `${scheme}://${host}${port === undefined ? "" : `:${port}`}`)
  .map(normalizeBerserkGatewayOrigin)
  .filter((origin): origin is string => origin !== undefined);

const othersArb = fc.dictionary(
  fc.constantFrom("noexp-t4", "codex", "berserk-claude", "berserk-codex", "mine"),
  fc.record({ driver: fc.constant(ProviderDriverKind.make("t4")), enabled: fc.boolean() }),
);

describe("berserkSavedGatewayOrigin", () => {
  it("returns the origin the last sign-in wrote into the N9 Harness instance, signed in or not", () => {
    fc.assert(
      fc.property(originArb, othersArb, fc.boolean(), (origin, others, enabled) => {
        expect(
          berserkSavedGatewayOrigin({
            ...others,
            [BERSERK_HARNESS_INSTANCE_ID]: harness(`${origin}/v1`, enabled),
          }),
        ).toBe(origin);
      }),
      { numRuns: 200 },
    );
  });

  it("saves nothing a sign-in could not have written, so callers fall back to the default gateway", () => {
    fc.assert(
      fc.property(
        othersArb,
        fc.oneof(
          fc.constant(undefined),
          fc.integer(),
          fc.constantFrom(
            "https://gw.example",
            "https://gw.example/api/v1",
            "ftp://gw.example/v1",
            "http://gw.example/v1",
            "https://user:pw@gw.example/v1",
            "not a url/v1",
          ),
        ),
        fc.boolean(),
        (others, baseUrl, enabled) => {
          expect(berserkSavedGatewayOrigin(others)).toBeUndefined();
          expect(
            berserkSavedGatewayOrigin({
              ...others,
              [BERSERK_HARNESS_INSTANCE_ID]: harness(baseUrl, enabled),
            }),
          ).toBeUndefined();
        },
      ),
      { numRuns: 200 },
    );
  });
});
