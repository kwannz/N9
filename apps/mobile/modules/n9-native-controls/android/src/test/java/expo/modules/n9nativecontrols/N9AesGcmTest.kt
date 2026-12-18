package expo.modules.n9nativecontrols

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class N9AesGcmTest {
  private val key = ByteArray(32) { it.toByte() }
  private val iv = ByteArray(12) { (0xa0 + it).toByte() }
  private val aad = "n9".toByteArray()
  private val plaintext = "hello e2ee".toByteArray()

  // Sealed by @noble/ciphers, the JS fallback, so both sides agree on `ciphertext‖tag`.
  private val sealed = "8e7d10412aeb678d0700c88306811a8099195b20802a2d86617d"
    .chunked(2).map { it.toInt(16).toByte() }.toByteArray()

  @Test
  fun sealsLikeTheJavaScriptFallback() {
    assertArrayEquals(sealed, N9AesGcm.seal(key, iv, aad, plaintext))
    assertArrayEquals(plaintext, N9AesGcm.open(key, iv, aad, sealed))
  }

  @Test
  fun refusesTamperedFrames() {
    val tampered = sealed.copyOf().also { it[0] = (it[0].toInt() xor 1).toByte() }
    assertNull(N9AesGcm.open(key, iv, aad, tampered))
    assertNull(N9AesGcm.open(key, iv, "t5".toByteArray(), sealed))
    assertNull(N9AesGcm.open(key, iv, aad, sealed.copyOf(8)))
    assertEquals(plaintext.size + 16, sealed.size)
  }
}
