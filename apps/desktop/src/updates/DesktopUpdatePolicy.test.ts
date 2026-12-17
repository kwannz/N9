// 职责：守护桌面更新策略与宿主托管开关解耦：自更新仅在受信 Feed 配置下启用。
// 边界：纯策略解析测试；不读写真实策略文件，不启动 Electron。
// 不变量：N9_HOSTED_SERVICES_ENABLED=false 不影响独立自更新；非法 Feed URL fail-closed。
import { expect, it } from "vite-plus/test";
import { N9_HOSTED_SERVICES_ENABLED, N9_SELF_UPDATE_ENABLED } from "@n9tools/shared/personalBuild";

import { resolveUpdatePolicy } from "./DesktopUpdatePolicy.ts";

it("keeps desktop updates decoupled from hosted services and fails closed on bad feed URLs", () => {
  expect(N9_HOSTED_SERVICES_ENABLED).toBe(false);
  expect(N9_SELF_UPDATE_ENABLED).toBe(true);
  expect(resolveUpdatePolicy(undefined)).toMatchObject({ mode: "auto", feedUrl: undefined });
  expect(
    resolveUpdatePolicy({
      schemaVersion: 1,
      organization: "Example Corp",
      limits: { updates: { mode: "auto", feedUrl: "https://updates.example.com/n9/" } },
    }),
  ).toMatchObject({ mode: "auto", feedUrl: "https://updates.example.com/n9" });
  expect(
    resolveUpdatePolicy({
      schemaVersion: 1,
      organization: "Example Corp",
      limits: { updates: { mode: "auto", feedUrl: "http://evil.example/n9" } },
    }),
  ).toMatchObject({
    mode: "off",
    feedUrl: undefined,
    allowNightly: false,
  });
  expect(
    resolveUpdatePolicy({
      schemaVersion: 1,
      organization: "Example Corp",
      limits: { updates: { mode: "auto", feedUrl: "https://evil.example/n9" } },
    }),
  ).toMatchObject({ mode: "auto", feedUrl: "https://evil.example/n9" });
});
