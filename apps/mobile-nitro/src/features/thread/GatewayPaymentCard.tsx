// 职责：apps/mobile 的 GatewayPaymentCard：网关实例回合因 HTTP 402 失败时提示充值，本会话首次见到该错误时自动打开 `/purchase`。
// 边界：判定与"只跳一次"在 @n9tools/client-runtime/gateway-purchase，与 web/desktop/mobile 同义；这里只渲染并用系统浏览器打开。
// 不变量：非网关实例或非 402 错误不渲染；充值页开在该实例实际使用的网关地址上；同一错误重复渲染不会重复跳转。
import { useAtomValue } from "@effect/atom-react";
import {
  claimPurchaseNavigation,
  threadGatewayPurchaseUrl,
} from "@n9tools/client-runtime/gateway-purchase";
import type { EnvironmentThreadShell } from "@n9tools/client-runtime/state/shell";
import { msg } from "gt-i18n";
import { useEffect } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { serverEnvironment } from "../../state/server.ts";

export function GatewayPaymentCard(props: { readonly thread: EnvironmentThreadShell }) {
  const theme = useTheme();
  const m = useMessages();
  const error = props.thread.runtime?.lastError ?? null;
  const instances = useAtomValue(serverEnvironment.configValueAtom(props.thread.environmentId))
    ?.settings.providerInstances;
  const purchaseUrl = threadGatewayPurchaseUrl(props.thread.runtime, instances);
  // Opens the gateway purchase page in the system browser once per HTTP 402 error.
  useEffect(() => {
    if (purchaseUrl === null || !claimPurchaseNavigation(error, purchaseUrl)) return;
    openUrl(purchaseUrl);
  }, [error, purchaseUrl]);
  if (purchaseUrl === null) return null;
  return (
    <View
      layout={{ gap: 4, padding: 12, borderWidth: 1 }}
      style={{
        background: theme.screen,
        borderColor: `${theme.warningForeground}40`,
        cornerRadius: 12,
      }}
    >
      <Text fontSize={14} color={theme.warningForeground}>
        {m(msg("Your balance is not enough for this request. Top up, then retry the turn."))}
      </Text>
      <Pressable
        onPress={() => openUrl(purchaseUrl)}
        layout={{ minHeight: 44, justifyContent: "center", marginTop: -8, marginBottom: -12 }}
      >
        <Text fontSize={14} fontWeight="medium" color={theme.primary}>
          {m(msg("Top up"))}
        </Text>
      </Pressable>
    </View>
  );
}
