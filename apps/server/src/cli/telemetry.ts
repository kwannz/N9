// 职责：`n9 telemetry [on|off]`——查看或切换是否向 Berserk 发送使用数据，不用打开设置界面。
// 边界：只改设置文件里的两个键；正在运行的 N9 会自己读到变化。
// 不变量：关与开都算已答复提示；命令行主动打开即视为已知情。
import { TELEMETRY_NOTICE_VERSION } from "@n9tools/contracts";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Argument, Command } from "effect/cli";

import { TELEMETRY_ON } from "../telemetry/telemetryNotice.ts";
import { baseDirFlag } from "./config.ts";
import { readSettingsObject, resolveSettingsPaths, updateSettingsFile } from "./theme.ts";

export const telemetryCommand = Command.make("telemetry", {
  state: Argument.Literals("state", ["on", "off"]).pipe(
    Argument.withDescription("on or off. Leave it out to see the current setting."),
    Argument.optional,
  ),
  baseDir: baseDirFlag,
}).pipe(
  Command.withDescription("Show whether N9 sends usage data to Berserk, or turn it on or off."),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const { settingsPath } = yield* resolveSettingsPaths(flags.baseDir);
      if (Option.isSome(flags.state)) {
        const enabled = flags.state.value === "on";
        yield* updateSettingsFile(settingsPath, (settings) => ({
          ...settings,
          productAnalyticsEnabled: enabled,
          telemetryNoticeSeen: TELEMETRY_NOTICE_VERSION,
        }));
        return yield* Console.log(
          enabled ? TELEMETRY_ON : "Usage data is off. Anything waiting to be sent is dropped.",
        );
      }
      const { settings } = yield* readSettingsObject(settingsPath);
      const seen = Number(settings.telemetryNoticeSeen ?? 0) >= TELEMETRY_NOTICE_VERSION;
      yield* Console.log(
        settings.productAnalyticsEnabled === false
          ? "Usage data is off."
          : seen
            ? "Usage data is on."
            : "Usage data is on, but nothing is sent until you answer: n9 telemetry on, or n9 telemetry off.",
      );
    }),
  ),
);
