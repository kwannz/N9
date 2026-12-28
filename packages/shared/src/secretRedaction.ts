// 职责：统一凭据脱敏器，供诊断上报与反馈脱敏共用，替代各处分散易漏的正则。
// 边界：纯函数、无副作用；只遮凭据，不处理用户主目录等隐私（调用方自理）。
// 不变量：对已遮蔽文本幂等；覆盖 URL 口令、整段 Authorization/Cookie 值、私钥块、
//        JWT、常见密钥前缀与 key=value 复合键（含下划线/驼峰复合键）。

const REDACTED = "[REDACTED]";

// A PEM private key block, including its BEGIN/END fences, across lines.
const PRIVATE_KEY_BLOCK =
  /-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----[\s\S]*?-----END (?:[A-Z0-9]+ )*PRIVATE KEY-----/g;

// A whole Authorization header value (Bearer, Basic, DPoP, anything) to end of line.
const AUTHORIZATION_HEADER = /\b((?:proxy-)?authorization[ \t]*:[ \t]*)[^\r\n]+/gi;

// A whole Cookie / Set-Cookie header value to end of line.
const COOKIE_HEADER = /\b((?:set-)?cookie[ \t]*:[ \t]*)[^\r\n]+/gi;

// The userinfo (user:password@) of any scheme://user:pass@host URL. Keeps the host for diagnosis.
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;

// A bare Bearer token outside a header line (JSON, prose).
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;

// A JSON Web Token: three dot-separated base64url segments.
const JWT = /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;

// Where a bare key can start: a word boundary, or right after an escaped line break or tab, as in a
// JSON-encoded log line.
const KEY_START = String.raw`(?:\b|(?<=\\[nrt]))`;

// Keys recognized by prefix alone. The trailing run keeps `.` for Google's dotted access tokens.
const LONG_KNOWN_PREFIX = String.raw`(?:sk-|[spr]k_live_|gh[pousr]_|github_pat_|glpat-|xox[a-z]-|xapp-|npm_|hf_|AIza|AKIA|ASIA|ya29\.)[A-Za-z0-9._-]{8,}`;

// Prefixes that also begin ordinary names (`xai-sdk`, `key_rotation`, `fw_update`). Each needs a long
// run of only the characters its issuer uses, which a name breaks with its next separator.
const PREFIX_WITH_LONG_RUN = [
  // xAI, Groq, Perplexity, Replicate, Fireworks, Cerebras, Linear; Stripe test keys.
  String.raw`(?:xai-|gsk_|pplx-|r8_|fw_|csk-|lin_api_|lin_oauth_|[spr]k_test_)[A-Za-z0-9]{20,}`,
  // Cursor, ElevenLabs, DigitalOcean.
  String.raw`(?:crsr_|key_|sk_|do[por]_v1_)[0-9a-f]{40,}`,
  // NVIDIA, Together, GitLab, Atlassian, PyPI, Docker, Google OAuth, Tailscale, Vault, N9 Connect.
  String.raw`(?:nvapi-|tgp_v1_|gl(?:ptt|dt|rt|cbt|oas|ft|agent|soat)-|AT[AC]TT3x|pypi-AgEI|dckr_pat_|GOCSPX-|1\/\/0|tskey-[a-z]+-|hv[sb]\.|n9env_)[A-Za-z0-9_-]{20,}`,
  // Webhook signing secrets, Sentry, 1Password service accounts.
  String.raw`(?:whsec_|sntry[su]_|ops_eyJ)[A-Za-z0-9+/_=-]{20,}`,
];

const TOKEN_PREFIX = new RegExp(
  `${KEY_START}(?:${[LONG_KNOWN_PREFIX, ...PREFIX_WITH_LONG_RUN].join("|")})`,
  "g",
);

// A sensitive-key word, possibly embedded in a longer snake/camel/kebab identifier
// (aws_secret_access_key, secret_key_base, X-Amz-Signature).
const KEY_WORD = String.raw`(?:api[_-]?key|apikey|access[_-]?key|secret[_-]?access[_-]?key|secret[_-]?key|token|secret|password|passphrase|passwd|pwd|authorization|credential|signature|sig)`;

// A key=value assignment whose key contains a sensitive word. Tolerates: compound keys with
// prefix/suffix words; `=`, `:`, or their URL-encoded forms `%3D` / `%3A`; spaces around the
// separator; plain or backslash-escaped quotes (one more JSON-escape layer). The negative
// lookahead keeps the substitution idempotent across repeated passes.
const SECRET_KV = new RegExp(
  String.raw`(?<![\w-])([\w-]*${KEY_WORD}[\w-]*(?:\\?["'])?\s*(?:[=:]|%3[da])\s*(?:\\?["'])?)(?!\[REDACTED\](?:[\s&"',;}]|$))[^\s&"',;}]+`,
  "giu",
);

// A CLI flag whose value follows a space: --api-key V, --token V, -p V, --password V. Another such
// label in between is not the value: `-p --api-key V` must lose V, not `--api-key`.
const CLI_SECRET_FLAG = String.raw`--?(?:[\w-]*${KEY_WORD}|[pP])`;
const MORE_SECRET_LABELS = String.raw`(?:(?:${CLI_SECRET_FLAG}|passphrase|passwd)\s+)*`;
const CLI_SECRET_ARG = new RegExp(
  String.raw`(?<![\w-])(${CLI_SECRET_FLAG})(\s+)${MORE_SECRET_LABELS}(?:\\?["'])?[^\s"']+`,
  "giu",
);

// A bare space-separated secret word (a tight set that is almost always followed by its value).
const BARE_SECRET_SPACE = new RegExp(
  String.raw`(?<![\w-])(passphrase|passwd)(\s+)${MORE_SECRET_LABELS}(?:\\?["'])?[^\s"']+`,
  "giu",
);

// A Chinese-labelled secret: 密码/口令/密钥/令牌/凭证/私钥 etc, with an ASCII or full-width separator.
const CJK_SECRET =
  /((?:密码|口令|密钥|密匙|令牌|凭证|凭据|私钥|访问密钥)\s*[:：=＝]\s*["']?)[^\s&"',，；。、]+/gu;

/**
 * Removes credentials from free text destined for a report, log, or public issue. Covers URL
 * userinfo, whole Authorization/Cookie header values, PEM private keys, JWTs, common key prefixes,
 * and `key=value` secrets (including compound keys). Idempotent: re-running leaves `[REDACTED]`.
 */
export function redactSecrets(text: string, replacement: string = REDACTED): string {
  return text
    .replace(PRIVATE_KEY_BLOCK, replacement)
    .replace(AUTHORIZATION_HEADER, `$1${replacement}`)
    .replace(COOKIE_HEADER, `$1${replacement}`)
    .replace(URL_USERINFO, `$1${replacement}@`)
    .replace(BEARER, `Bearer ${replacement}`)
    .replace(JWT, replacement)
    .replace(TOKEN_PREFIX, replacement)
    .replace(SECRET_KV, `$1${replacement}`)
    .replace(CLI_SECRET_ARG, `$1$2${replacement}`)
    .replace(BARE_SECRET_SPACE, `$1$2${replacement}`)
    .replace(CJK_SECRET, `$1${replacement}`);
}

/** The individual patterns, for callers that run their own span-union redactor (e.g. scrubFeedback). */
export const SECRET_PATTERNS = {
  PRIVATE_KEY_BLOCK,
  AUTHORIZATION_HEADER,
  COOKIE_HEADER,
  URL_USERINFO,
  BEARER,
  JWT,
  TOKEN_PREFIX,
  SECRET_KV,
  CLI_SECRET_ARG,
  BARE_SECRET_SPACE,
  CJK_SECRET,
} as const;
