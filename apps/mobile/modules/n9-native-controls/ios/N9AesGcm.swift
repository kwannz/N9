import CryptoKit
import Foundation

/// AES-256-GCM for the E2EE tunnel, sealed as `ciphertext‖tag` like the JS `AesGcmProvider`.
enum N9AesGcm {
  private static let tagLength = 16

  static func seal(key: Data, iv: Data, aad: Data, plaintext: Data) throws -> Data {
    let box = try AES.GCM.seal(
      plaintext,
      using: try symmetricKey(key),
      nonce: try AES.GCM.Nonce(data: iv),
      authenticating: aad
    )
    return box.ciphertext + box.tag
  }

  /// Nil when authentication fails.
  static func open(key: Data, iv: Data, aad: Data, sealed: Data) -> Data? {
    guard sealed.count >= tagLength,
      let key = try? symmetricKey(key),
      let nonce = try? AES.GCM.Nonce(data: iv),
      let box = try? AES.GCM.SealedBox(
        nonce: nonce,
        ciphertext: sealed.prefix(sealed.count - tagLength),
        tag: sealed.suffix(tagLength)
      )
    else { return nil }
    return try? AES.GCM.open(box, using: key, authenticating: aad)
  }

  private static func symmetricKey(_ key: Data) throws -> SymmetricKey {
    guard key.count == 32 else { throw CryptoKitError.incorrectKeySize }
    return SymmetricKey(data: key)
  }
}
