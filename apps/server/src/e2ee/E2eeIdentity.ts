// 职责：主机持久的 X25519 E2EE 身份，配对链接里 `e2ee=` 锁定的就是它的公钥。
// 边界：私钥只落在 ServerSecretStore，只交给 /ws/e2ee 握手；服务端与 `n9 pair` 读同一份密钥。
// 不变量：同一 N9 home 跨重启公钥不变；私钥绝不写日志、不出本进程。
import { encodeHostKeyParam } from "@n9tools/shared/remoteE2ee/tunnel";
import { type E2eeKeyPair, keyPairFromSecretKey } from "@n9tools/shared/remoteE2ee/session";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

const SECRET_NAME = "e2ee-x25519-identity";

export class E2eeIdentity extends Context.Service<
  E2eeIdentity,
  {
    readonly keyPair: E2eeKeyPair;
    /** The public key as the pairing-URL fragment value. */
    readonly hostKeyParam: string;
  }
>()("n9/e2ee/E2eeIdentity") {}

const fromSecretKey = (secretKey: Uint8Array) => {
  const keyPair = keyPairFromSecretKey(secretKey);
  return E2eeIdentity.of({ keyPair, hostKeyParam: encodeHostKeyParam(keyPair.publicKey) });
};

export const read = (secrets: ServerSecretStore.ServerSecretStore["Service"]) =>
  secrets.getOrCreateRandom(SECRET_NAME, 32).pipe(Effect.map(fromSecretKey));

const make = ServerSecretStore.ServerSecretStore.pipe(Effect.flatMap(read));

export const layer = Layer.effect(E2eeIdentity, make);

export const layerTest = (secretKey: Uint8Array = new Uint8Array(32).fill(7)) =>
  Layer.succeed(E2eeIdentity, fromSecretKey(secretKey));
