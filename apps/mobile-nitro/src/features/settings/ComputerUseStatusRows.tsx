// 职责：在服务端设置页显示某个环境的 computer use 可用性，并请求打开缺失权限的授权窗口。
// 边界：授权窗口出现在运行服务端的电脑上，手机只负责发起请求与重新读取状态。
// 不变量：只在挂载、App 回到前台和请求之后读取，不轮询；没有写权限时不显示授权按钮。
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { runAtomCommand } from "@n9tools/client-runtime/state/runtime";
import { describeComputerUseSetup } from "@n9tools/client-runtime/state/server";
import type { ComputerUsePermissionId } from "@n9tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useEffect, useEffectEvent, useState } from "react";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { onAppStateChange } from "../../platform/deviceSignals.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { alert } from "../../ui/uikit.ts";
import { ActionRow, TextBlock } from "./controls.tsx";
import type { SettingsTarget } from "./EnvironmentPicker.tsx";

export function ComputerUseStatusRows(props: {
  readonly environment: Pick<SettingsTarget, "environmentId" | "label">;
}) {
  const { environmentId, label } = props.environment;
  const m = useMessages();
  const statusAtom = serverEnvironment.computerUseStatus({ environmentId, input: {} });
  const status = useAtomValue(statusAtom);
  const refresh = useAtomRefresh(statusAtom);
  const canOpen = useAtomValue(
    serverEnvironment.openComputerUsePermissions.permissionAtom(environmentId),
  );
  const [opening, setOpening] = useState<ComputerUsePermissionId | null>(null);
  const refreshOnReturn = useEffectEvent(refresh);

  useEffect(
    () =>
      onAppStateChange((state) => {
        if (state === "active") refreshOnReturn();
      }),
    [],
  );

  const open = async (id: ComputerUsePermissionId) => {
    setOpening(id);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.openComputerUsePermissions,
      { environmentId, input: { id } },
      { reportFailure: false },
    );
    setOpening(null);
    refresh();
    if (result._tag === "Failure") {
      alert(m(msg("Could not open the permission window")), formatQueryError(result.cause, m));
    }
  };

  const data = AsyncResult.getOrElse(status, () => null);
  const setup = data === null ? null : describeComputerUseSetup(data, m);
  const error = status._tag === "Failure" ? formatQueryError(status.cause, m) : null;
  const missing = error === null && canOpen ? (setup?.missing ?? []) : [];

  return (
    <View>
      <TextBlock
        title={label}
        lines={[
          error ?? setup?.message ?? m(msg("Checking computer use…")),
          missing.length > 0
            ? m(
                msg`The permission window opens on the computer that runs ${{ environment: label }}, not on this device.`,
              )
            : null,
        ]}
      />
      {missing.map(({ id, grantLabel }) => (
        <ActionRow
          key={id}
          icon="lock"
          title={grantLabel}
          busy={opening === id}
          disabled={opening !== null}
          onPress={() => void open(id)}
        />
      ))}
    </View>
  );
}
