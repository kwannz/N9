// 职责：网关实例回合因 HTTP 402 失败时在输入框上方提示：余额不足/欠款提示充值并在本会话首次见到该错误时自动打开 `/purchase`；Key 配额不足提示去控制台调高配额。
// 边界：判定与"只跳一次"在 @n9tools/client-runtime/gateway-purchase，与 web/desktop 同义；这里只渲染并用系统浏览器打开。
// 不变量：非网关实例或非 402 错误不渲染；页面开在该实例实际使用的网关地址上；Key 配额错误从不自动跳转；同一错误重复渲染不会重复跳转。
import { useAtomValue } from "@effect/atom-react";
import {
  claimPurchaseNavigation,
  threadGatewayPaymentAction,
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
  const action = threadGatewayPaymentAction(thread.runtime, instances);
  const purchaseUrl = action?.kind === "top_up" ? action.url : null;
  // oxlint-disable-next-line n9code/no-unreasoned-state-sync -- opens the gateway purchase page in the system browser once per HTTP 402 error
  useEffect(() => {
    if (purchaseUrl === null || !claimPurchaseNavigation(error, purchaseUrl)) return;
    void tryOpenExternalUrl(purchaseUrl);
  }, [error, purchaseUrl]);
  if (action === null) return null;
  const keyQuota = action.kind === "raise_key_quota";
  return (
    <View
      accessibilityRole="alert"
      className="mx-3 mb-2 gap-1 rounded-xl border border-warning-foreground/25 bg-screen p-3"
    >
      <Text className="text-sm text-warning-foreground">
        {keyQuota
          ? gt`This API key has used up its quota. Topping up does not lift it: raise the key's quota in the Berserk console, then retry the turn.`
          : gt`Your balance is not enough for this request. Top up, then retry the turn.`}
      </Text>
      <Pressable
        accessibilityRole="link"
        hitSlop={{ left: 8, right: 8 }}
        onPress={() => void tryOpenExternalUrl(action.url)}
        className="-mb-3 -mt-2 min-h-11 justify-center self-start active:opacity-70"
      >
        <Text className="text-sm font-n9-medium text-primary">
          {keyQuota ? gt`Open API keys` : gt`Top up`}
        </Text>
      </Pressable>
    </View>
  );
}
