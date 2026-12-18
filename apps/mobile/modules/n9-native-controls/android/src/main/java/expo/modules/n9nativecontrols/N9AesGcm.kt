package expo.modules.n9nativecontrols

import java.security.GeneralSecurityException
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/** AES-256-GCM for the E2EE tunnel, sealed as `ciphertext‖tag` like the JS `AesGcmProvider`. */
internal object N9AesGcm {
  private const val TAG_BITS = 128

  fun seal(key: ByteArray, iv: ByteArray, aad: ByteArray, plaintext: ByteArray): ByteArray =
    cipher(Cipher.ENCRYPT_MODE, key, iv, aad).doFinal(plaintext)

  /** Null when authentication fails. */
  fun open(key: ByteArray, iv: ByteArray, aad: ByteArray, sealed: ByteArray): ByteArray? = try {
    cipher(Cipher.DECRYPT_MODE, key, iv, aad).doFinal(sealed)
  } catch (_: GeneralSecurityException) {
    null
  }

  private fun cipher(mode: Int, key: ByteArray, iv: ByteArray, aad: ByteArray): Cipher {
    require(key.size == 32) { "An AES-256-GCM key is 32 bytes." }
    return Cipher.getInstance("AES/GCM/NoPadding").apply {
      init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(TAG_BITS, iv))
      updateAAD(aad)
    }
  }
}
