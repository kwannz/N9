// 职责：首次启动与升级后，在发出任何使用数据之前告知一次发什么、不发什么，并当场给出“关闭”。
// 边界：只读写主环境的两项设置；真正是否发送由 server 判断。环境变量或组织策略已关掉时不出现。
// 不变量：两个按钮都算答复；不点就一直在，且在答复之前 server 不发送。
import { useAtomValue } from "@effect/atom-react";
import {
  type EnvironmentId,
  gatewayOfInstanceId,
  type ServerConfig,
  TELEMETRY_NOTICE_VERSION,
} from "@n9tools/contracts";
import { Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";

import { usePrimaryEnvironmentId } from "../state/environments";
import { serverEnvironment } from "../state/server";
import { useAtomCommand } from "../state/use-atom-command";
import { Button } from "./ui/button";

const NO_CONFIG_ATOM = Atom.make(null);

/** Whether this server would send usage data but its user has not answered the current notice. */
export const needsTelemetryNotice = (
  config: Pick<ServerConfig, "settings" | "telemetryAvailable"> | null,
): boolean =>
  config?.telemetryAvailable === true &&
  config.settings.productAnalyticsEnabled &&
  config.settings.telemetryNoticeSeen < TELEMETRY_NOTICE_VERSION &&
  Object.entries(config.settings.providerInstances).some(
    ([id, instance]) => gatewayOfInstanceId(id) === "berserk" && instance.enabled !== false,
  );

export function TelemetryNotice() {
  const environmentId = usePrimaryEnvironmentId();
  const config = useAtomValue(
    environmentId === null ? NO_CONFIG_ATOM : serverEnvironment.configValueAtom(environmentId),
  );
  return environmentId !== null && needsTelemetryNotice(config) ? (
    <TelemetryNoticeCard environmentId={environmentId} />
  ) : null;
}

function TelemetryNoticeCard({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const answer = (enabled: boolean) =>
    void update({
      environmentId,
      input: {
        patch: {
          telemetryNoticeSeen: TELEMETRY_NOTICE_VERSION,
          ...(enabled ? {} : { productAnalyticsEnabled: false }),
        },
      },
    });
  return (
    <section
      aria-label={gt`Usage data`}
      className="fixed right-4 bottom-4 z-50 w-88 max-w-[calc(100vw-2rem)] rounded-lg border bg-popover p-4 text-sm text-popover-foreground shadow-lg"
    >
      <h2 className="font-medium">
        <T>N9 sends usage data to Berserk</T>
      </h2>
      <p className="mt-1 text-muted-foreground">
        {gt`It is linked to your account: version, OS, feature names, durations, error kinds and request ids. Never prompts, replies, code, file paths, repository names or commands. Nothing has been sent yet.`}
      </p>
      <div className="mt-3 flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={() => answer(false)}>
          <T>Turn off</T>
        </Button>
        <Button size="sm" onClick={() => answer(true)}>
          <T>OK</T>
        </Button>
      </div>
    </section>
  );
}
