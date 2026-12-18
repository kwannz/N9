// 职责：集中声明个人版构建的能力开关，隔离宿主服务、产品分析与自更新三条独立链路。
// 边界：仅导出编译期布尔常量；不读取环境变量，不依赖任何平台或 Effect 运行时。
// 不变量：N9_HOSTED_SERVICES_ENABLED 恒为 false；自更新仍须在运行时通过受信 HTTPS Feed URL 校验。
/**
 * This checkout is a personal build: feedback upload, N9 Connect and relay tracing, crash
 * reports, OTLP export, and update feeds are unreachable while this is false.
 * No environment variable turns them back on.
 */
export const N9_HOSTED_SERVICES_ENABLED: boolean = false;

/**
 * Independent switch: product analytics can run, but only after the user opts in and only to the
 * ingest target the build owner configured at build time.
 */
export const N9_PRODUCT_ANALYTICS_ENABLED: boolean = true;

/** Independent switch: self-update is unlocked only when a trusted HTTPS feed URL is configured. */
export const N9_SELF_UPDATE_ENABLED: boolean = true;
