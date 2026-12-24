// 职责：Berserk 网关默认地址的唯一定义，以及已停用的旧默认地址到现用地址的换算；换正式域名只改这里。
// 边界：零依赖（官网 Astro 也直接引用）；只给默认值，用户登录时自填的地址照常优先。
// 不变量：scheme + host[:port]，无路径、无尾斜杠；其余代码与文案一律从这里取，不得另行硬编码；
// 停用列表只收 Berserk 自己用过、现已不再应答的默认地址，换算前后是同一个网关。
export const BERSERK_GATEWAY_ORIGIN = "https://platform.berserkapi.com";

/** Earlier defaults that no longer answer. An address saved on one moves to the current default. */
export const BERSERK_RETIRED_ORIGINS: ReadonlyArray<string> = [
  "https://test-platform.berserkapi.com",
  "https://35-220-233-163.sslip.io",
];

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
