// 职责：在服务端设置页显示某个环境的 computer use 可用性，并请求打开缺失权限的授权窗口。
// 边界：授权窗口出现在运行服务端的电脑上，手机只负责发起请求与重新读取状态。
// 不变量：只在挂载、App 回到前台和请求之后读取，不轮询；没有写权限时不显示授权按钮。
import { useAtomValue } from "@effect/atom-react";
import { describeComputerUseSetup } from "@n9tools/client-runtime/state/server";
import type { ComputerUsePermissionId } from "@n9tools/contracts";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { Alert, AppState, View } from "react-native";

import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRowLayout } from "../../../components/ui/ListRowLayout";
import { formatEnvironmentQueryError, useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import type { SettingsTarget } from "../settings-environment-filter";

export function ComputerUseStatusRows({
  environment: { environmentId, label },
}: {
  readonly environment: Pick<SettingsTarget, "environmentId" | "label">;
}) {
  const gt = useGT();
  const m = useMessages();
  const { data, error, refresh } = useEnvironmentQuery(
    serverEnvironment.computerUseStatus({ environmentId, input: {} }),
  );
  const canOpen = useAtomValue(
    serverEnvironment.openComputerUsePermissions.permissionAtom(environmentId),
  );
  const openPermissions = useAtomCommand(serverEnvironment.openComputerUsePermissions, {
    reportFailure: false,
  });
  const [opening, setOpening] = useState<ComputerUsePermissionId | null>(null);
  const refreshOnReturn = useEffectEvent(refresh);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- a permission is granted on the computer, so read again when the user comes back to the app
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshOnReturn();
    });
    return () => subscription.remove();
  }, []);

  const open = async (id: ComputerUsePermissionId) => {
    setOpening(id);
    const result = await openPermissions({ environmentId, input: { id } });
    setOpening(null);
    refresh();
    if (result._tag === "Failure") {
      Alert.alert(
        gt`Could not open the permission window`,
        formatEnvironmentQueryError(result.cause, m),
      );
    }
  };

  const setup = data === null ? null : describeComputerUseSetup(data, m);
  const missing = error === null && canOpen ? (setup?.missing ?? []) : [];

  return (
    <>
      <View className="border-t border-border-subtle">
        <ListRowLayout
          icon="desktopcomputer"
          label={label}
          description={error ?? setup?.message ?? gt`Checking computer use…`}
        />
      </View>
      {missing.map(({ id, grantLabel }) => (
        <View key={id} className="border-t border-border-subtle">
          <ListActionRow
            icon="exclamationmark.shield"
            label={grantLabel}
            description={gt`The permission window opens on the computer that runs ${{ environment: label }}, not on this device.`}
            loading={opening === id}
            disabled={opening !== null}
            onPress={() => void open(id)}
          />
        </View>
      ))}
    </>
  );
}
