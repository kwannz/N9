/**
 * This checkout is a personal build: product analytics, feedback upload, T4 Connect and relay
 * tracing, crash reports, OTLP export, and update feeds are unreachable while this is false.
 * No environment variable turns them back on.
 */
export const T4_HOSTED_SERVICES_ENABLED: boolean = false;
