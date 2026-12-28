// 职责：以属性测试固化凭据脱敏不变量——任意密钥放进任意凭据写法后，输出不含其任何连续 8 字符。
// 边界与依赖：只测纯函数 redactSecrets；不触网络、文件或真实上报目的地。
// 核心不变量：URL 口令 / 整段 Authorization、Cookie / 私钥块 / JWT / 前缀 / key=value 全部遮蔽；幂等；不误伤正文。
import * as fc from "fast-check";
import { describe, expect, it } from "vite-plus/test";

import { redactSecrets } from "./secretRedaction.ts";

// Realistic secret alphabet: base64url plus the dot of dotted tokens/JWTs. Real provider keys,
// cookies, and JWT segments never contain `~`, whitespace, `@`, `/`, or quotes.
const secret = fc.stringMatching(/^[A-Za-z0-9._-]{12,48}$/);
const noise = fc.string({ maxLength: 40 });

/** The credential shapes a report body realistically carries, including every follow-up named. */
const shapes = (s: string): ReadonlyArray<string> => [
  `Authorization: Bearer ${s}`,
  `Authorization: Basic ${s}`,
  `https://user:${s}@host.example/x`,
  `postgres://u:${s}@h/db`,
  `Cookie: n9_session_123=${s}`,
  `{"access_token":"${s}"}`,
  `access_token=${s}`,
  `sk-ant-api03-${s}`,
  `?token=${s}`,
  `-----BEGIN RSA PRIVATE KEY-----\n${s}\n-----END RSA PRIVATE KEY-----`,
  // CLI flags with a space-separated value.
  `--api-key ${s}`,
  `--token ${s}`,
  `-p ${s}`,
  `passphrase ${s}`,
  // One more JSON-escape layer (backslash-escaped quotes).
  `{\\"apiKey\\":\\"${s}\\"}`,
  // A sensitive word with extra words around it.
  `aws_secret_access_key = ${s}`,
  `secret_key_base=${s}`,
  // URL-encoded separator and signed-URL signature parameters.
  `password%3D${s}&next=1`,
  `https://h/o?X-Amz-Signature=${s}&X-Amz-Date=1`,
  `?sig=${s}&t=1`,
  `signature=${s}`,
  // Chinese labels with ASCII or full-width separators.
  `密码：${s}`,
  `口令=${s}`,
  `密钥：${s}`,
];

const chars = (pattern: RegExp) => fc.stringMatching(pattern);
const alnum = chars(/^[A-Za-z0-9]{24,64}$/);
const urlSafe = chars(/^[A-Za-z0-9_-]{24,64}$/);
const base64 = chars(/^[A-Za-z0-9+/]{24,64}$/);
const hex = chars(/^[0-9a-f]{40,64}$/);

/** Keys printed with no label around them, each with the characters its issuer uses. */
const bareKeys: ReadonlyArray<readonly [prefix: string, rest: fc.Arbitrary<string>]> = [
  // Model providers and speech.
  ...["xai-", "gsk_", "pplx-", "r8_", "fw_", "csk-"].map((prefix) => [prefix, alnum] as const),
  ...["nvapi-", "tgp_v1_", "sk-ant-", "sk-proj-", "sk-or-v1-", "AIza"].map(
    (prefix) => [prefix, urlSafe] as const,
  ),
  ...["crsr_", "key_", "sk_"].map((prefix) => [prefix, hex] as const),
  // Source control, issue trackers and registries.
  ...["glptt-", "gldt-", "glrt-", "glcbt-", "gloas-", "ATATT3x", "ATCTT3x"].map(
    (prefix) => [prefix, urlSafe] as const,
  ),
  ...["lin_api_", "lin_oauth_", "ghp_", "npm_"].map((prefix) => [prefix, alnum] as const),
  ...["pypi-AgEI", "dckr_pat_", "xoxc-", "xoxd-", "xoxe-"].map(
    (prefix) => [prefix, urlSafe] as const,
  ),
  // Clouds, networks, secret stores and payments.
  ...["GOCSPX-", "1//0", "tskey-auth-", "hvs.", "n9env_"].map(
    (prefix) => [prefix, urlSafe] as const,
  ),
  ...["sk_test_", "rk_test_", "pk_test_"].map((prefix) => [prefix, alnum] as const),
  ...["dop_v1_", "doo_v1_", "dor_v1_"].map((prefix) => [prefix, hex] as const),
  ...["whsec_", "sntrys_", "ops_eyJ"].map((prefix) => [prefix, base64] as const),
];

const windows8 = (value: string): ReadonlyArray<string> => {
  const out: string[] = [];
  for (let i = 0; i + 8 <= value.length; i += 1) out.push(value.slice(i, i + 8));
  return out;
};

describe("redactSecrets", () => {
  it("leaves no 8-char run of a secret in any credential shape, around any text, across newlines", () => {
    fc.assert(
      fc.property(
        secret,
        noise,
        noise,
        fc.integer({ min: 0, max: shapes("x").length - 1 }),
        fc.boolean(),
        (value, before, after, shapeIndex, newline) => {
          const separator = newline ? "\n" : " ";
          const text = `${before}${separator}${shapes(value)[shapeIndex]}${separator}${after}`;
          for (const window of windows8(value)) {
            expect(redactSecrets(text).includes(window)).toBe(false);
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  // A flag right before another one used to take that flag's name for its value.
  it("redacts the value behind a run of secret flags", () => {
    expect(redactSecrets("-p --api-key .aAa_0A___0_ ")).not.toContain("aAa_0A");
    const label = fc.constantFrom("-p", "--token", "--api-key", "--password", "passphrase");
    fc.assert(
      fc.property(fc.array(label, { minLength: 1, maxLength: 4 }), secret, (labels, value) => {
        const out = redactSecrets(`run ${labels.join(" ")} ${value} now`);
        for (const window of windows8(value)) expect(out.includes(window)).toBe(false);
      }),
      { numRuns: 200 },
    );
  });

  // Guarantees every generator shape is actually exercised (not left to a random index), and
  // that each specific shape — CLI flags, double-escaped JSON, URL-encoded, Chinese — redacts.
  it("redacts every shape the generator produces, for several secrets", () => {
    const secrets = ["aB3xYz90mnopQR", "Gh12._-Jk34LMNop", "ya29.AbCdEf_01234567"];
    for (const value of secrets) {
      for (const shape of shapes(value)) {
        const out = redactSecrets(`prefix text ${shape} trailing text`);
        for (const window of windows8(value)) {
          expect(out.includes(window), `shape leaked a secret window: ${shape}`).toBe(false);
        }
      }
    }
  });

  it.each(bareKeys)("redacts a bare %s key wherever it stands", (prefix, rest) => {
    const edge = fc.constantFrom(" ", "\n", "\\n", "\\t", '"', "'", "(", "`", ",", ":", "=", "密");
    fc.assert(
      fc.property(rest, edge, edge, noise, noise, (body, left, right, before, after) => {
        const out = redactSecrets(`${before}${left}${prefix}${body}${right}${after}`);
        for (const window of windows8(body)) expect(out.includes(window)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("redacts a URL password of any non-delimiter bytes", () => {
    fc.assert(
      fc.property(fc.stringMatching(/^[^\s/@]{12,40}$/), (password) => {
        const out = redactSecrets(`git clone https://bob:${password}@host/repo failed`);
        for (const window of windows8(password)) expect(out.includes(window)).toBe(false);
      }),
      { numRuns: 300 },
    );
  });

  it("is idempotent", () => {
    const once = redactSecrets(
      'Authorization: Basic dXNlcjpwdw== and {"refresh_token":"abc12345678"}',
    );
    expect(redactSecrets(once)).toBe(once);
  });

  it("keeps the header label and host while dropping the value", () => {
    expect(redactSecrets("Authorization: Bearer abc12345678")).toBe("Authorization: [REDACTED]");
    expect(redactSecrets("Cookie: a=b; n9_session=secretvalue123")).toBe("Cookie: [REDACTED]");
    expect(redactSecrets("https://u:p4ssw0rd-secret@h/x")).toBe("https://[REDACTED]@h/x");
  });

  it("does not over-redact ordinary prose", () => {
    const prose = "retry the token refresh in 3s, see the logs for details";
    expect(redactSecrets(prose)).toBe(prose);
    // Names that start like a key, as stack traces and package lists print them.
    const names =
      "@ai-sdk/xai-responses-streaming-adapter fw_update_download_progress_handler " +
      "key_rotation_scheduled_for_tomorrow ops_dashboard gsk_error r8_minify csk-1 " +
      "commit 50f24c36a1b2c3d4e5f60718293a4b5c6d7e8f90 run 1//2";
    expect(redactSecrets(names)).toBe(names);
  });
});
