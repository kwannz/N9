// 职责：在服务端设置页显示某个环境的 computer use 可用性与各项权限，并请求打开授权窗口或重置权限。
// 边界：授权窗口出现在运行服务端的电脑上，手机只负责发起请求与重新读取状态。
// 不变量：只在挂载、App 回到前台、手动刷新和请求之后读取，不轮询；没有写权限时不能授权或重置。
import { useAtomValue } from "@effect/atom-react";
import {
  describeComputerUseOpenResult,
  describeComputerUseReset,
  describeComputerUseSetup,
} from "@n9tools/client-runtime/state/server";
import type { ComputerUsePermissionId } from "@n9tools/contracts";
import { useGT, useLocale, useMessages } from "gt-react-native";
import { useEffect, useEffectEvent, useState } from "react";
import { AppState, View } from "react-native";

import * as Dialog from "../../../components/ui/Dialog";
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
  const locale = useLocale();
  const { data, error, isPending, refresh } = useEnvironmentQuery(
    serverEnvironment.computerUseStatus({ environmentId, input: {} }),
  );
  const canOpen = useAtomValue(
    serverEnvironment.openComputerUsePermissions.permissionAtom(environmentId),
  );
  const openPermissions = useAtomCommand(serverEnvironment.openComputerUsePermissions, {
    reportFailure: false,
  });
  const canReset = useAtomValue(
    serverEnvironment.resetComputerUsePermissions.permissionAtom(environmentId),
  );
  const resetPermissions = useAtomCommand(serverEnvironment.resetComputerUsePermissions, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState<ComputerUsePermissionId | "reset" | null>(null);
  const refreshOnReturn = useEffectEvent(refresh);

  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- a permission is granted on the computer, so read again when the user comes back to the app
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") refreshOnReturn();
    });
    return () => subscription.remove();
  }, []);

  const open = async (id: ComputerUsePermissionId) => {
    setBusy(id);
    const result = await openPermissions({ environmentId, input: { id, locale } });
    setBusy(null);
    refresh();
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Could not open the permission window`,
        formatEnvironmentQueryError(result.cause, m),
      );
      return;
    }
    const { title, nextStep } = describeComputerUseOpenResult(result.value, m);
    Dialog.alert(title, nextStep ?? undefined);
  };

  const reset = async () => {
    setBusy("reset");
    const result = await resetPermissions({ environmentId, input: {} });
    setBusy(null);
    refresh();
    if (result._tag === "Failure") {
      Dialog.alert(
        gt`Could not reset computer use access`,
        formatEnvironmentQueryError(result.cause, m),
      );
      return;
    }
    Dialog.alert(gt`Computer use access was reset`);
  };

  const setup = data === null || error !== null ? null : describeComputerUseSetup(data, m);
  const permissions = setup?.permissions ?? [];
  const message = error ?? setup?.message ?? gt`Checking computer use…`;

  return (
    <>
      <View className="border-t border-border-subtle">
        <ListRowLayout
          icon="desktopcomputer"
          label={label}
          description={
            permissions.length > 0 && canOpen
              ? `${message}\n${gt`The permission window opens on the computer that runs ${{ environment: label }}, not on this device.`}`
              : message
          }
        />
      </View>
      {permissions.map(({ id, granted, label: permission, stateLabel, openLabel }) => {
        const icon = granted ? "checkmark.circle" : "exclamationmark.shield";
        return (
          <View key={id} className="border-t border-border-subtle">
            {canOpen ? (
              <ListActionRow
                icon={icon}
                label={openLabel}
                description={stateLabel}
                loading={busy === id}
                disabled={busy !== null}
                onPress={() => void open(id)}
              />
            ) : (
              <ListRowLayout icon={icon} label={permission} description={stateLabel} />
            )}
          </View>
        );
      })}
      <View className="border-t border-border-subtle">
        <ListActionRow
          icon="arrow.clockwise"
          label={gt`Refresh`}
          loading={isPending}
          disabled={busy !== null}
          onPress={refresh}
        />
      </View>
      {setup?.canReset === true && canReset ? (
        <View className="border-t border-border-subtle">
          <ListActionRow
            icon="arrow.uturn.backward"
            label={busy === "reset" ? gt`Resetting access…` : gt`Reset access`}
            tone="danger"
            loading={busy === "reset"}
            disabled={isPending || busy !== null}
            onPress={() =>
              Dialog.confirm({
                ...describeComputerUseReset(label, m),
                confirmText: gt`Reset access`,
                destructive: true,
                onConfirm: () => void reset(),
              })
            }
          />
        </View>
      ) : null}
    </>
  );
}
