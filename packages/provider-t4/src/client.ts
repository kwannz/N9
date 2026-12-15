// 职责：向客户端描述 T4 Harness 驱动（标签、图标、设置表单），不引入任何服务端模块。
// 边界：只导出浏览器安全的定义；不含 Pi 或 Node 依赖。
// 不变量：hasDefaultInstance 为 false，实例必须由用户在 Labs 开启后手动添加；
// featured 为 true，让“添加提供方”首屏就能选中它。
import { defineProviderClient } from "@t4tools/provider-core/client";

import { T4_HARNESS_DRIVER_KIND, T4HarnessSettings } from "./settings.ts";

export const t4HarnessClient = defineProviderClient({
  driverKind: T4_HARNESS_DRIVER_KIND,
  label: "N9 Harness",
  hasDefaultInstance: false,
  featured: true,
  settingsSchema: T4HarnessSettings,
  icon: {
    viewBox: "0 0 100 100",
    fill: { light: "#006B50", dark: "#A0FFCE" },
    paths: [
      {
        d: "M8 14H20V21H28V28H72V21H80V14H92V36H95V76H82V85H18V76H5V36H8ZM21 45V67H79V45ZM31 50H41V62H31ZM59 50H69V62H59Z",
        fillRule: "evenodd",
      },
    ],
  },
});
