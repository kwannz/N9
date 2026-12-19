// 职责：网关实例回合因 HTTP 402（余额不足）失败时，在输入框上方提示充值，并在本会话首次见到该错误时自动打开 `/purchase`。
// 边界：判定与"只跳一次"在 @n9tools/client-runtime/gateway-purchase，与 web/desktop 同义；这里只渲染并用系统浏览器打开。
// 不变量：非网关实例或非 402 错误不渲染；充值页开在该实例实际使用的网关地址上；同一错误重复渲染不会重复跳转。
import { useAtomValue } from "@effect/atom-react";
import {
  claimPurchaseNavigation,
  threadGatewayPurchaseUrl,
} from "@n9tools/client-runtime/gateway-purchase";
import type { EnvironmentThreadShell } from "@n9tools/client-runtime/state/shell";
import { useGT } from "gt-react-native";
import { useEffect } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { serverEnvironment } from "../../state/server";

export function GatewayPaymentCard({ thread }: { thread: EnvironmentThreadShell }) {
  const gt = useGT();
  const error = thread.runtime?.lastError ?? null;
  const instances = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId))?.settings
    .providerInstances;
  const purchaseUrl = threadGatewayPurchaseUrl(thread.runtime, instances);
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- opens the gateway purchase page in the system browser once per HTTP 402 error
  useEffect(() => {
    if (purchaseUrl === null || !claimPurchaseNavigation(error, purchaseUrl)) return;
    void tryOpenExternalUrl(purchaseUrl);
  }, [error, purchaseUrl]);
  if (purchaseUrl === null) return null;
  return (
    <View
      accessibilityRole="alert"
      className="mx-3 mb-2 gap-1 rounded-xl border border-warning-foreground/25 bg-screen p-3"
    >
      <Text className="text-sm text-warning-foreground">
        {gt`Your balance is not enough for this request. Top up, then retry the turn.`}
      </Text>
      <Pressable
        accessibilityRole="link"
        hitSlop={{ left: 8, right: 8 }}
        onPress={() => void tryOpenExternalUrl(purchaseUrl)}
        className="-mb-3 -mt-2 min-h-11 justify-center self-start active:opacity-70"
      >
        <Text className="text-sm font-n9-medium text-primary">{gt`Top up`}</Text>
      </Pressable>
    </View>
  );
}
