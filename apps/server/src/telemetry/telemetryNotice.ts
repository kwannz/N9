// 职责：在终端里告知一次“发什么、不发什么、怎么开关”；只告知，不代替用户答复。
// 边界：只在有人看得到的终端里、已连接 Berserk 账号时打印；网页与桌面由界面上的提示负责；答复只来自界面或 `n9 telemetry on|off`。
// 不变量：这里从不改设置，所以打印过不等于同意；“打印过”另记在数据目录的一个文件里，只用来避免每次启动都打印。
import { TELEMETRY_NOTICE_VERSION } from "@n9tools/contracts";
import * as HostProcess from "@n9tools/shared/HostProcess";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import { gatewayGroupsOf } from "../gateway/gatewayInstances.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { environmentAllowsTelemetry } from "./AnalyticsService.ts";

const CONTENT = [
  "  version, OS, feature names, durations, error kinds and request ids.",
  "  Never prompts, replies, code, file paths, repository names or commands.",
];

/** What `n9 telemetry on` answers with. */
export const TELEMETRY_ON = [
  "N9 sends usage data to your Berserk gateway, linked to your account:",
  ...CONTENT,
  "Turn it off at any time: n9 telemetry off",
].join("\n");

const TELEMETRY_NOTICE = [
  "N9 can send usage data to your Berserk gateway, linked to your account:",
  ...CONTENT,
  "Nothing is sent until you answer, in the app or with one of these:",
  "  n9 telemetry on",
  "  n9 telemetry off",
].join("\n");

export const printTelemetryNotice = Effect.fn("printTelemetryNotice")(
  function* (terminal: boolean) {
    const settings = yield* ServerSettingsService;
    const { mode, stateDir } = yield* ServerConfig.ServerConfig;
    const current = yield* settings.getSettings;
    if (
      mode === "desktop" ||
      !terminal ||
      !current.productAnalyticsEnabled ||
      current.telemetryNoticeSeen >= TELEMETRY_NOTICE_VERSION ||
      !gatewayGroupsOf("berserk", current.providerInstances).some((group) => group.enabled) ||
      settings.managedPolicy?.limits?.telemetry === false ||
      !environmentAllowsTelemetry(yield* HostProcess.Environment)
    ) {
      return;
    }
    const fs = yield* FileSystem.FileSystem;
    const printedPath = (yield* Path.Path).join(stateDir, "telemetry-notice-printed");
    const printed = yield* fs.readFileString(printedPath).pipe(Effect.orElseSucceed(() => "0"));
    if (Number(printed) >= TELEMETRY_NOTICE_VERSION) return;
    yield* Console.log(`\n${TELEMETRY_NOTICE}\n`);
    yield* fs.writeFileString(printedPath, String(TELEMETRY_NOTICE_VERSION));
  },
  Effect.ignoreCause({ log: true }),
);
