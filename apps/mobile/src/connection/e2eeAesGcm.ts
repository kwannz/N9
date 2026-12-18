import type { AesGcmProvider } from "@n9tools/client-runtime/e2ee";
import { nobleAesGcm } from "@n9tools/shared/remoteE2ee/session";

/** The synchronous AES-GCM functions of the `N9NativeControls` module (CryptoKit / javax.crypto). */
export interface NativeAesGcm {
  aesGcmSeal(key: Uint8Array, iv: Uint8Array, aad: Uint8Array, plaintext: Uint8Array): Uint8Array;
  aesGcmOpen(
    key: Uint8Array,
    iv: Uint8Array,
    aad: Uint8Array,
    sealed: Uint8Array,
  ): Uint8Array | null;
}

// Frames reach the provider as views into larger buffers, so the probe uses offset views too.
const view = (bytes: Uint8Array) => {
  const backing = new Uint8Array(bytes.length + 16).fill(0xee);
  backing.set(bytes, 7);
  return backing.subarray(7, 7 + bytes.length);
};

const probe = () => ({
  key: view(Uint8Array.from({ length: 32 }, (_, index) => index)),
  iv: view(Uint8Array.from({ length: 12 }, (_, index) => 0xa0 + index)),
  aad: view(new TextEncoder().encode("n9")),
  plaintext: view(new TextEncoder().encode("hello e2ee")),
});

const equalBytes = (left: Uint8Array, right: unknown) =>
  right instanceof Uint8Array &&
  left.length === right.length &&
  left.every((value, index) => value === right[index]);

const nativeProvider = (native: NativeAesGcm): AesGcmProvider => ({
  seal: (key, iv, aad, plaintext) => native.aesGcmSeal(key, iv, aad, plaintext),
  open: (key, iv, aad, sealed) => {
    try {
      return native.aesGcmOpen(key, iv, aad, sealed) ?? null;
    } catch {
      return null;
    }
  },
});

/** Whether `provider` seals and opens byte for byte like noble, and refuses a forged tag. */
function agreesWithNoble(provider: AesGcmProvider): boolean {
  const { key, iv, aad, plaintext } = probe();
  try {
    const sealed: unknown = provider.seal(key, iv, aad, plaintext);
    if (!equalBytes(nobleAesGcm.seal(key, iv, aad, plaintext), sealed)) return false;
    const forged = view(sealed as Uint8Array);
    forged[forged.length - 1]! ^= 1;
    return (
      equalBytes(plaintext, provider.open(key, iv, aad, view(sealed as Uint8Array))) &&
      provider.open(key, iv, aad, forged) === null
    );
  } catch {
    return false;
  }
}

/**
 * The native AES-GCM when the binary has it and it agrees with noble; noble otherwise (tests,
 * web, an older binary). A mismatch would break every frame, so it is checked once up front.
 */
export function resolveAesGcm(native: Partial<NativeAesGcm> | null): AesGcmProvider {
  if (typeof native?.aesGcmSeal !== "function" || typeof native.aesGcmOpen !== "function") {
    return nobleAesGcm;
  }
  const provider = nativeProvider(native as NativeAesGcm);
  const agrees = agreesWithNoble(provider);
  console.info(`[e2ee] AES-GCM: ${agrees ? "native" : "noble (native disagreed)"}`);
  return agrees ? provider : nobleAesGcm;
}
