// 职责：用属性测试固化 QR 配对深链解析——N9 与改名前的 T4 scheme 都要解出 pairingUrl。
// 边界：只测纯函数 extractPairingUrlFromQrPayload，不触达网络或原生层。
// 不变量：非 n9/t4code scheme 的载荷必须原样返回，避免误解包第三方链接。
import { describe, expect, it } from "@effect/vitest";
import * as fc from "fast-check";

import { extractPairingUrlFromQrPayload } from "./pairing.ts";

const PAIRING_SCHEMES = ["n9", "t4code"] as const;

describe("extractPairingUrlFromQrPayload", () => {
  it("unwraps the pairing url from N9 and legacy T4 deep links", () => {
    fc.assert(
      fc.property(fc.constantFrom(...PAIRING_SCHEMES), fc.webUrl(), (scheme, pairingUrl) => {
        const payload = `${scheme}://pair?${new URLSearchParams({ pairingUrl })}`;
        expect(extractPairingUrlFromQrPayload(payload)).toBe(pairingUrl.trim());
      }),
    );
  });

  it("leaves other schemes untouched", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[a-z][a-z0-9-]{0,8}$/), (scheme) => {
        fc.pre(!(PAIRING_SCHEMES as ReadonlyArray<string>).includes(scheme));
        const payload = `${scheme}://pair?pairingUrl=https%3A%2F%2Fhost%2F`;
        expect(extractPairingUrlFromQrPayload(payload)).toBe(payload);
      }),
    );
  });
});
