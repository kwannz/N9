// 职责：E2EE v2 握手消息（e2ee_hello / e2ee_ready）的严格校验与 transcript 编码，移植自 Orca（MIT，见 LICENSE-orca）。
// 边界：纯函数；协议字符串与字段编码与 Orca 逐字节一致（orcaVectors.fixture.json 互通测试约束）。
// 不变量：任何多余字段、非规范 base64、能力与选择不匹配、上下文不一致都返回 null（fail-closed）。

import { concatBytes, decodeCanonicalBase64, uint32BE, utf8 } from "./bytes.ts";

export const E2EE_V2_PROTOCOL = "orca-mobile-e2ee";
export const E2EE_V2_TRANSCRIPT_DOMAIN = "orca-mobile-e2ee/v2/transcript";

export type E2eeCipher = "xsalsa20-poly1305" | "aes-256-gcm";
export type E2eePayloadKind = "text" | "binary";
export type E2eeTransport = "direct" | "relay";

export interface E2eeContext {
  readonly protocol: typeof E2EE_V2_PROTOCOL;
  readonly initiator: "mobile";
  readonly responder: "desktop";
  readonly transport: E2eeTransport;
  readonly relayHostId?: string;
}

export interface E2eeHello {
  readonly type: "e2ee_hello";
  readonly v: 2;
  readonly clientPublicKeyB64: string;
  readonly clientNonceB64: string;
  readonly capabilities: {
    readonly framing: readonly [2];
    readonly payloadKinds: readonly ["text", "binary"];
    readonly ciphers?: ReadonlyArray<E2eeCipher>;
  };
  readonly context: E2eeContext;
}

export interface E2eeReady {
  readonly type: "e2ee_ready";
  readonly v: 2;
  readonly desktopPublicKeyB64: string;
  readonly clientNonceB64: string;
  readonly desktopNonceB64: string;
  readonly selection: {
    readonly framing: 2;
    readonly payloadKinds: readonly ["text", "binary"];
    readonly cipher?: E2eeCipher;
  };
  readonly context: E2eeContext;
}

export interface ValidatedHandshake {
  readonly hello: E2eeHello;
  readonly ready: E2eeReady;
  readonly clientPublicKey: Uint8Array;
  readonly desktopPublicKey: Uint8Array;
  readonly clientNonce: Uint8Array;
  readonly desktopNonce: Uint8Array;
}

const BASE64URL_16_PATTERN = /^[A-Za-z0-9_-]{16}$/;

type UnknownRecord = Record<string, unknown>;
const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function isExactRecord(value: unknown, keys: ReadonlyArray<string>): value is UnknownRecord {
  if (!isRecord(value)) return false;
  const actual = Object.keys(value).sort();
  const expected = [...keys].sort();
  return actual.length === expected.length && actual.every((key, index) => key === expected[index]);
}

export const isE2eeCipher = (value: unknown): value is E2eeCipher =>
  value === "xsalsa20-poly1305" || value === "aes-256-gcm";

const hasValidCiphers = (value: unknown): value is ReadonlyArray<E2eeCipher> =>
  Array.isArray(value) &&
  value.length > 0 &&
  value.length <= 2 &&
  value.every(isE2eeCipher) &&
  new Set(value).size === value.length;

const isTextBinaryPayloadKinds = (value: unknown): boolean =>
  Array.isArray(value) && value.length === 2 && value[0] === "text" && value[1] === "binary";

export function isE2eeHelloShape(value: unknown): value is E2eeHello {
  return (
    isExactRecord(value, [
      "type",
      "v",
      "clientPublicKeyB64",
      "clientNonceB64",
      "capabilities",
      "context",
    ]) &&
    value.type === "e2ee_hello" &&
    value.v === 2 &&
    hasExactCapabilities(value.capabilities) &&
    parseContext(value.context) !== null &&
    decodeCanonicalBase64(value.clientPublicKeyB64, 32) !== null &&
    decodeCanonicalBase64(value.clientNonceB64, 32) !== null
  );
}

function hasExactCapabilities(value: unknown): boolean {
  if (!isRecord(value)) return false;
  const hasCiphers = "ciphers" in value;
  return (
    isExactRecord(
      value,
      hasCiphers ? ["framing", "payloadKinds", "ciphers"] : ["framing", "payloadKinds"],
    ) &&
    Array.isArray(value.framing) &&
    value.framing.length === 1 &&
    value.framing[0] === 2 &&
    isTextBinaryPayloadKinds(value.payloadKinds) &&
    (!hasCiphers || hasValidCiphers(value.ciphers))
  );
}

function hasMatchingSelection(capabilities: E2eeHello["capabilities"], value: unknown): boolean {
  const offered = capabilities.ciphers;
  return (
    isExactRecord(
      value,
      offered !== undefined ? ["framing", "payloadKinds", "cipher"] : ["framing", "payloadKinds"],
    ) &&
    value.framing === 2 &&
    isTextBinaryPayloadKinds(value.payloadKinds) &&
    (offered === undefined || (isE2eeCipher(value.cipher) && offered.includes(value.cipher)))
  );
}

function parseContext(value: unknown): E2eeContext | null {
  if (!isRecord(value)) return null;
  const transport = value.transport;
  const keys =
    transport === "relay"
      ? ["protocol", "initiator", "responder", "transport", "relayHostId"]
      : ["protocol", "initiator", "responder", "transport"];
  if (!isExactRecord(value, keys)) return null;
  if (
    value.protocol !== E2EE_V2_PROTOCOL ||
    value.initiator !== "mobile" ||
    value.responder !== "desktop" ||
    (transport !== "direct" && transport !== "relay")
  ) {
    return null;
  }
  if (
    transport === "relay" &&
    (typeof value.relayHostId !== "string" || !BASE64URL_16_PATTERN.test(value.relayHostId))
  ) {
    return null;
  }
  return value as unknown as E2eeContext;
}

const contextsEqual = (left: E2eeContext, right: E2eeContext): boolean =>
  left.protocol === right.protocol &&
  left.initiator === right.initiator &&
  left.responder === right.responder &&
  left.transport === right.transport &&
  left.relayHostId === right.relayHostId;

export function validateE2eeHandshake(
  helloValue: unknown,
  readyValue: unknown,
): ValidatedHandshake | null {
  if (
    !isExactRecord(helloValue, [
      "type",
      "v",
      "clientPublicKeyB64",
      "clientNonceB64",
      "capabilities",
      "context",
    ]) ||
    !isExactRecord(readyValue, [
      "type",
      "v",
      "desktopPublicKeyB64",
      "clientNonceB64",
      "desktopNonceB64",
      "selection",
      "context",
    ]) ||
    helloValue.type !== "e2ee_hello" ||
    helloValue.v !== 2 ||
    readyValue.type !== "e2ee_ready" ||
    readyValue.v !== 2 ||
    !hasExactCapabilities(helloValue.capabilities) ||
    !hasMatchingSelection(
      helloValue.capabilities as E2eeHello["capabilities"],
      readyValue.selection,
    ) ||
    readyValue.clientNonceB64 !== helloValue.clientNonceB64
  ) {
    return null;
  }
  const helloContext = parseContext(helloValue.context);
  const readyContext = parseContext(readyValue.context);
  if (!helloContext || !readyContext || !contextsEqual(helloContext, readyContext)) return null;
  const clientPublicKey = decodeCanonicalBase64(helloValue.clientPublicKeyB64, 32);
  const desktopPublicKey = decodeCanonicalBase64(readyValue.desktopPublicKeyB64, 32);
  const clientNonce = decodeCanonicalBase64(helloValue.clientNonceB64, 32);
  const desktopNonce = decodeCanonicalBase64(readyValue.desktopNonceB64, 32);
  if (!clientPublicKey || !desktopPublicKey || !clientNonce || !desktopNonce) return null;
  return {
    hello: helloValue as unknown as E2eeHello,
    ready: readyValue as unknown as E2eeReady,
    clientPublicKey,
    desktopPublicKey,
    clientNonce,
    desktopNonce,
  };
}

const encodeNumberList = (values: ReadonlyArray<number>): Uint8Array =>
  concatBytes([uint32BE(values.length), ...values.map(uint32BE)]);

const encodeStringList = (values: ReadonlyArray<string>): Uint8Array =>
  concatBytes([
    uint32BE(values.length),
    ...values.map((value) => {
      const bytes = utf8(value);
      return concatBytes([uint32BE(bytes.length), bytes]);
    }),
  ]);

export function encodeE2eeTranscript(handshake: ValidatedHandshake): Uint8Array {
  const { hello, ready } = handshake;
  const contextFields = (prefix: string, context: E2eeContext): Array<[string, Uint8Array]> => [
    [`${prefix}.context.protocol`, utf8(context.protocol)],
    [`${prefix}.context.initiator`, utf8(context.initiator)],
    [`${prefix}.context.responder`, utf8(context.responder)],
    [`${prefix}.context.transport`, utf8(context.transport)],
    [`${prefix}.context.relay-host-id`, utf8(context.relayHostId ?? "")],
  ];
  const fields: Array<[string, Uint8Array]> = [
    ["domain", utf8(E2EE_V2_TRANSCRIPT_DOMAIN)],
    ["mobile-to-desktop.type", utf8(hello.type)],
    ["mobile-to-desktop.version", uint32BE(hello.v)],
    ["mobile-to-desktop.client-public-key", handshake.clientPublicKey],
    ["mobile-to-desktop.client-nonce", handshake.clientNonce],
    ["mobile-to-desktop.capabilities.framing", encodeNumberList(hello.capabilities.framing)],
    [
      "mobile-to-desktop.capabilities.payload-kinds",
      encodeStringList(hello.capabilities.payloadKinds),
    ],
  ];
  if (hello.capabilities.ciphers) {
    fields.push([
      "mobile-to-desktop.capabilities.ciphers",
      encodeStringList(hello.capabilities.ciphers),
    ]);
  }
  fields.push(
    ...contextFields("mobile-to-desktop", hello.context),
    ["desktop-to-mobile.type", utf8(ready.type)],
    ["desktop-to-mobile.version", uint32BE(ready.v)],
    ["desktop-to-mobile.desktop-public-key", handshake.desktopPublicKey],
    ["desktop-to-mobile.client-nonce-echo", handshake.clientNonce],
    ["desktop-to-mobile.desktop-nonce", handshake.desktopNonce],
    ["desktop-to-mobile.selection.framing", uint32BE(ready.selection.framing)],
    ["desktop-to-mobile.selection.payload-kinds", encodeStringList(ready.selection.payloadKinds)],
  );
  if (ready.selection.cipher) {
    fields.push(["desktop-to-mobile.selection.cipher", utf8(ready.selection.cipher)]);
  }
  fields.push(...contextFields("desktop-to-mobile", ready.context));
  return concatBytes(
    fields.map(([name, value]) => {
      const nameBytes = utf8(name);
      return concatBytes([uint32BE(nameBytes.length), nameBytes, uint32BE(value.length), value]);
    }),
  );
}
