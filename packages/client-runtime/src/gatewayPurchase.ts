// 职责：网关 HTTP 402 → 充值页（`/purchase`）的判定与"每个错误只自动跳一次"的会话内认领，供 web/desktop/mobile/mobile-nitro 共用。
// 边界：纯客户端逻辑；402 文本判定与充值地址取自 @n9tools/contracts，打开浏览器由各端自己做。
// 不变量：只有 402 时要去充值的网关（Berserk，`berserk-*`）的失败回合才给出充值地址，NOEXP 不跳；充值页开在该实例实际使用的网关地址上
// （读不出时才回落默认地址）；同一 (地址, 错误) 本会话至多认领一次。
import {
  GATEWAY_ACCOUNTS,
  type GatewayInstanceAddress,
  gatewayOfInstanceId,
  gatewayOriginOfInstance,
  gatewayTopUpUrl,
  isGatewayPaymentRequired,
  type ProviderInstanceId,
} from "@n9tools/contracts";

/** Provider instances by id, as server settings hold them; only their addresses are read. */
export type GatewayInstanceAddresses = Readonly<Record<string, GatewayInstanceAddress>>;

/**
 * The purchase page for an HTTP 402 on a gateway that sends it there, on the address the failing
 * instance uses (a custom origin from sign-in included); null for anything else.
 */
export function gatewayPurchaseUrlFor(
  instanceId: ProviderInstanceId | string | null | undefined,
  error: string | null | undefined,
  instances?: GatewayInstanceAddresses,
): string | null {
  if (instanceId == null || !isGatewayPaymentRequired(error)) return null;
  const gateway = gatewayOfInstanceId(instanceId);
  return gateway === undefined || !GATEWAY_ACCOUNTS[gateway].topUpOnPaymentRequired
    ? null
    : gatewayTopUpUrl(gateway, gatewayOriginOfInstance(instances?.[instanceId]));
}

/** A failed run's purchase page, from the thread's runtime summary. */
export function threadGatewayPurchaseUrl(
  runtime:
    | {
        readonly status: string;
        readonly providerInstanceId: ProviderInstanceId | string;
        readonly lastError: string | null;
      }
    | null
    | undefined,
  instances?: GatewayInstanceAddresses,
): string | null {
  if (runtime == null || runtime.status !== "failed") return null;
  return gatewayPurchaseUrlFor(runtime.providerInstanceId, runtime.lastError, instances);
}

const openedPurchaseErrors = new Set<string>();

/**
 * The first sighting of a given HTTP 402 error this session claims the automatic jump to the
 * purchase page; later renders and repeats of the same error only show the button.
 */
export function claimPurchaseNavigation(error: string | null, purchaseUrl: string | null): boolean {
  if (error === null || purchaseUrl === null || !isGatewayPaymentRequired(error)) return false;
  const key = `${purchaseUrl}\u0000${error}`;
  if (openedPurchaseErrors.has(key)) return false;
  openedPurchaseErrors.add(key);
  return true;
}
