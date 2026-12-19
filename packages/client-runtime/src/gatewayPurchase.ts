// 职责：网关 HTTP 402 → 充值页（`/purchase`）或 Key 配额页（`/console/keys`）的判定与"每个错误只自动跳一次"的会话内认领，供 web/desktop/mobile/mobile-nitro 共用。
// 边界：纯客户端逻辑；402 文本判定与地址取自 @n9tools/contracts，打开浏览器由各端自己做。
// 不变量：只有 402 时要去充值的网关（Berserk，`berserk-*`）的失败回合才给出地址，NOEXP 不跳；Key 配额 402 只给配额页、从不给充值页也不自动跳转；
// 页面开在该实例实际使用的网关地址上（读不出时才回落默认地址）；同一 (地址, 错误) 本会话至多认领一次。
import {
  GATEWAY_ACCOUNTS,
  type GatewayInstanceAddress,
  gatewayOfInstanceId,
  gatewayOriginOfInstance,
  gatewayKeysUrl,
  gatewayTopUpUrl,
  isGatewayKeyQuotaExceeded,
  isGatewayPaymentRequired,
  type ProviderInstanceId,
} from "@n9tools/contracts";

/** Provider instances by id, as server settings hold them; only their addresses are read. */
export type GatewayInstanceAddresses = Readonly<Record<string, GatewayInstanceAddress>>;

/** What a gateway instance's HTTP 402 asks of the user, and the page that does it. */
export type GatewayPaymentAction =
  | { readonly kind: "top_up"; readonly url: string }
  | { readonly kind: "raise_key_quota"; readonly url: string };

/**
 * The page for an HTTP 402 on a gateway that sends it somewhere, on the address the failing
 * instance uses (a custom origin from sign-in included): the API key page when the key's own quota
 * ran out (a top-up cannot lift it), else the purchase page; null for anything else.
 */
export function gatewayPaymentActionFor(
  instanceId: ProviderInstanceId | string | null | undefined,
  error: string | null | undefined,
  instances?: GatewayInstanceAddresses,
): GatewayPaymentAction | null {
  if (instanceId == null || !isGatewayPaymentRequired(error)) return null;
  const gateway = gatewayOfInstanceId(instanceId);
  if (gateway === undefined || !GATEWAY_ACCOUNTS[gateway].topUpOnPaymentRequired) return null;
  const origin = gatewayOriginOfInstance(instances?.[instanceId]);
  if (isGatewayKeyQuotaExceeded(error)) {
    const url = gatewayKeysUrl(gateway, origin);
    return url === null ? null : { kind: "raise_key_quota", url };
  }
  return { kind: "top_up", url: gatewayTopUpUrl(gateway, origin) };
}

type ThreadRuntime =
  | {
      readonly status: string;
      readonly providerInstanceId: ProviderInstanceId | string;
      readonly lastError: string | null;
    }
  | null
  | undefined;

/** A failed run's gateway 402 action, from the thread's runtime summary. */
export function threadGatewayPaymentAction(
  runtime: ThreadRuntime,
  instances?: GatewayInstanceAddresses,
): GatewayPaymentAction | null {
  if (runtime == null || runtime.status !== "failed") return null;
  return gatewayPaymentActionFor(runtime.providerInstanceId, runtime.lastError, instances);
}

const openedPurchaseErrors = new Set<string>();

/**
 * The first sighting of a given HTTP 402 error this session claims the automatic jump to the
 * purchase page; later renders and repeats of the same error only show the button. A key quota
 * 402 never jumps: buying credit would not help.
 */
export function claimPurchaseNavigation(error: string | null, purchaseUrl: string | null): boolean {
  if (error === null || purchaseUrl === null || !isGatewayPaymentRequired(error)) return false;
  if (isGatewayKeyQuotaExceeded(error)) return false;
  const key = `${purchaseUrl}\u0000${error}`;
  if (openedPurchaseErrors.has(key)) return false;
  openedPurchaseErrors.add(key);
  return true;
}
