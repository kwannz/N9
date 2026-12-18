// 职责：守住「卡片显示的网关地址」与「服务端不带地址时实际使用的网关」出自同一纯函数。
// 边界：纯函数性质测试；不触设置存储与网络。
// 不变量：只有 BerserkAPI 的 N9 Harness 实例 baseUrl 形如 `<规范 origin>/v1` 时才算已保存地址，否则为 undefined；
// BerserkAPI 实例 id 与网关账号（NOEXP、Berserk）实例 id 互不相交，任一方退出都不会停用另一方。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import {
  BERSERK_HARNESS_INSTANCE_ID,
  BERSERK_INSTANCE_ID_PREFIX,
  berserkSavedGatewayOrigin,
  isBerserkInstanceId,
  normalizeBerserkGatewayOrigin,
} from "./berserk.ts";
import { GATEWAY_ACCOUNT_IDS, gatewayInstancePrefix, gatewayOfInstanceId } from "./noexp.ts";
import { ProviderDriverKind, type ProviderInstanceConfig } from "./providerInstance.ts";

// Sign-out only disables the instance, so the saved address must survive `enabled: false`.
const harness = (baseUrl: unknown, enabled: boolean): ProviderInstanceConfig => ({
  driver: ProviderDriverKind.make("n9"),
  enabled,
  config: { protocol: "openai-chat", baseUrl },
});

const originArb = fc
  .tuple(
    fc.constantFrom("https", "http"),
    fc.constantFrom("203.0.113.7", "gw.example", "localhost", "127.0.0.1", "api.test"),
    fc.option(fc.integer({ min: 1, max: 65535 }), { nil: undefined }),
  )
  .map(([scheme, host, port]) => `${scheme}://${host}${port === undefined ? "" : `:${port}`}`)
  .map(normalizeBerserkGatewayOrigin)
  .filter((origin): origin is string => origin !== undefined);

const othersArb = fc.dictionary(
  fc.constantFrom("noexp-n9-1", "codex", "berserk-claude-1", "berserk-codex-0", "mine"),
  fc.record({ driver: fc.constant(ProviderDriverKind.make("n9")), enabled: fc.boolean() }),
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

describe("BerserkAPI instance ids", () => {
  // Every id a gateway account sign-in can write (`<gateway>-<claude|codex|n9>-<group>`) and every
  // id BerserkAPI writes, checked exhaustively: a sign-out of either side must never touch the other.
  const suffixes = ["claude", "codex", "n9", "t4"].flatMap((driver) => [
    driver,
    ...Array.from({ length: 33 }, (_, group) => `${driver}-${group}`),
  ]);

  it("never fall under a gateway account, and no gateway account id is a BerserkAPI id", () => {
    for (const suffix of suffixes) {
      const ours = `${BERSERK_INSTANCE_ID_PREFIX}${suffix}`;
      expect(isBerserkInstanceId(ours)).toBe(true);
      expect(gatewayOfInstanceId(ours)).toBeUndefined();
      for (const gateway of GATEWAY_ACCOUNT_IDS) {
        const theirs = `${gatewayInstancePrefix(gateway)}${suffix}`;
        expect(gatewayOfInstanceId(theirs)).toBe(gateway);
        expect(isBerserkInstanceId(theirs)).toBe(false);
      }
    }
    expect(gatewayOfInstanceId(BERSERK_HARNESS_INSTANCE_ID)).toBeUndefined();
  });
});
