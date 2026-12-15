import type { AesGcmProvider, E2eePlatformHooks } from "@n9tools/client-runtime/e2ee";
import { requireOptionalNativeModule } from "expo";
import * as ExpoCrypto from "expo-crypto";

import { type NativeAesGcm, resolveAesGcm } from "./e2eeAesGcm";

function loadNativeAesGcm(): Partial<NativeAesGcm> | null {
  try {
    return typeof requireOptionalNativeModule === "function"
      ? requireOptionalNativeModule<Partial<NativeAesGcm>>("T4NativeControls")
      : null;
  } catch {
    return null;
  }
}

let aesGcm: AesGcmProvider | null = null;
// Resolved on first use, so importing this module never touches native code.
const platformAesGcm = () => (aesGcm ??= resolveAesGcm(loadNativeAesGcm()));

/** Hardware AES-GCM and native randomness for E2EE routes. Hermes has no Web Crypto. */
export const mobileE2eeHooks: E2eePlatformHooks = {
  randomBytes: (length) => ExpoCrypto.getRandomBytes(length),
  aesGcm: {
    seal: (key, iv, aad, plaintext) => platformAesGcm().seal(key, iv, aad, plaintext),
    open: (key, iv, aad, sealed) => platformAesGcm().open(key, iv, aad, sealed),
  },
};
