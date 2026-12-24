// 职责：Berserk 网关默认地址的唯一定义；换正式域名只改这一行。
// 边界：零依赖（官网 Astro 也直接引用）；只给默认值，用户登录时自填的地址照常优先。
// 不变量：scheme + host[:port]，无路径、无尾斜杠；其余代码与文案一律从这里取，不得另行硬编码。
export const BERSERK_GATEWAY_ORIGIN = "https://test-platform.berserkapi.com";
