// 职责：读出一个网关分组实际使用的地址与密钥，供余额查询与遥测共用。
// 边界：只读设置里的实例与密钥引用；不触网、不写设置。
// 不变量：读不到的密钥引用视为没有；地址只取 scheme + host[:port]。
import { isSecretReference } from "@n9tools/contracts";
import type * as SecretResolver from "@n9tools/secret-provider-core/server/SecretResolver";
import * as Effect from "effect/Effect";

import { relayInstanceCredentialSource } from "../provider/relayModelDiscovery.ts";
import { type GatewayGroupInstances, gatewayOriginOf } from "./gatewayInstances.ts";

/** 分组里第一个存了密钥的实例的密钥；读不到的引用视为没有。 */
export const gatewayGroupKey = Effect.fn("gateway.groupKey")(function* (
  secrets: SecretResolver.SecretResolver["Service"],
  group: GatewayGroupInstances,
) {
  for (const [, instance] of group.instances) {
    const stored = relayInstanceCredentialSource(instance).apiKey;
    if (stored === undefined) continue;
    if (!isSecretReference(stored)) {
      if (stored.trim() !== "") return stored.trim();
      continue;
    }
    const [value] = yield* secrets.read([stored]).pipe(Effect.orElseSucceed(() => [undefined]));
    if (value !== undefined && value.trim() !== "") return value.trim();
  }
  return undefined;
});

/** 分组落盘时的网关地址：取自它第一个实例的 Base URL。 */
export const gatewayGroupOrigin = (group: GatewayGroupInstances): string | undefined => {
  const instance = group.instances[0]?.[1];
  return instance === undefined
    ? undefined
    : gatewayOriginOf(relayInstanceCredentialSource(instance).baseUrl);
};

export const gatewayCredential = Effect.fn("gateway.credential")(function* (
  secrets: SecretResolver.SecretResolver["Service"],
  group: GatewayGroupInstances,
) {
  const origin = gatewayGroupOrigin(group);
  const apiKey = yield* gatewayGroupKey(secrets, group);
  return origin === undefined || apiKey === undefined ? undefined : { origin, apiKey };
});
