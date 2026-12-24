// 职责：Berserk 网关默认地址的唯一定义，以及已停用的旧默认地址到现用地址的换算；换正式域名只改这里。
// 边界：零依赖（官网 Astro 也直接引用）；只给默认值，用户登录时自填的地址照常优先。
// 不变量：scheme + host[:port]，无路径、无尾斜杠，其余代码与文案一律从这里取；停用列表只收 Berserk 用过且已不再应答的默认地址（同一网关）；
// 纯接口域名只在取“登录接口与页面所在地址”时换算，模型请求仍发往用户填写的地址。
export const BERSERK_GATEWAY_ORIGIN = "https://platform.berserkapi.com";

/** Earlier defaults that no longer answer. An address saved on one moves to the current default. */
export const BERSERK_RETIRED_ORIGINS: ReadonlyArray<string> = [
  "https://test-platform.berserkapi.com",
  "https://35-220-233-163.sslip.io",
];

/** Berserk's API-only host: it answers `/v1/*` and nothing else, so it has no sign-in and no pages. */
export const BERSERK_API_ORIGIN = "https://api.berserkapi.com";

/**
 * The origin that serves `origin`'s sign-in API and pages: the current default for the API-only
 * host and for retired addresses, else `origin` itself.
 */
export const berserkSiteOrigin = (origin: string): string => {
  const current = withCurrentBerserkOrigin(origin);
  return current.trim().toLowerCase() === BERSERK_API_ORIGIN ? BERSERK_GATEWAY_ORIGIN : current;
};

/** `url` moved to the current default when it is on a retired Berserk address, else unchanged. */
export const withCurrentBerserkOrigin = (url: string): string => {
  const trimmed = url.trim();
  const lower = trimmed.toLowerCase();
  for (const retired of BERSERK_RETIRED_ORIGINS) {
    // The character after the host must end it, or a look-alike host would be rewritten too.
    if (lower === retired || lower.startsWith(`${retired}/`)) {
      return `${BERSERK_GATEWAY_ORIGIN}${trimmed.slice(retired.length)}`;
    }
  }
  return url;
};
