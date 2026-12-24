import CUADomain
import CryptoKit
import Foundation

package enum Channel: String { case work, control }

// One owner per lane. Pairing material must arrive privately from the
// platform-verified launcher, never via argv, environment or a socket greeting.
package struct Pairing {
  package let key: SymmetricKey
  package let transcript: Data

  package init(
    secret: Data, firstHello: Data, challenge: String, arch: String, device: String, desktop: String
  ) throws {
    guard secret.count == 32, secret.contains(where: { $0 != 0 }),
      !firstHello.isEmpty, firstHello.count <= 262144,
      challenge.count == 64, challenge.allSatisfy({ $0.isHexDigit && !$0.isUppercase })
    else { throw Refusal.forbidden }
    key = SymmetricKey(data: secret)
    let binding = try JSONSerialization.data(
      withJSONObject: ["darwin", arch, device, desktop], options: [.withoutEscapingSlashes])
    transcript = Data(SHA256.hash(data: firstHello + Data(challenge.utf8) + binding))
  }
  private func input(_ stage: String) -> Data { Data("agh-cua-v2/\(stage)/".utf8) + transcript }
  private func proof(_ stage: String) -> String {
    HMAC<SHA256>.authenticationCode(for: input(stage), using: key).map {
      String(format: "%02x", $0)
    }.joined()
  }
  package var helperProof: String { proof("helper") }
  package func finish(hostProof: Data) throws -> (
    ready: String, work: AuthenticatedLane, control: AuthenticatedLane
  ) {
    guard
      HMAC<SHA256>.isValidAuthenticationCode(hostProof, authenticating: input("host"), using: key)
    else { throw Refusal.forbidden }
    return (
      proof("ready"), AuthenticatedLane(key: key, transcript: transcript, channel: .work),
      AuthenticatedLane(key: key, transcript: transcript, channel: .control)
    )
  }
}

package final class AuthenticatedLane {
  private struct Envelope: Decodable {
    let seq: UInt64
    let body, tag: Data
    var encoded: Data {
      Data(
        #"{"seq":\#(seq),"body":"\#(body.base64EncodedString())","tag":"\#(tag.base64EncodedString())"}"#
          .utf8)
    }
  }
  private let transcript: Data
  private var tx, rx: SymmetricKey?
  private var sent: UInt64 = 0
  private var received: UInt64 = 0
  package init(key: SymmetricKey, transcript: Data, channel: Channel) {
    self.transcript = transcript
    func derive(_ sender: String) -> SymmetricKey {
      HKDF<SHA256>.deriveKey(
        inputKeyMaterial: key, salt: transcript,
        info: Data("agh-cua-v2/\(channel.rawValue)/\(sender)".utf8), outputByteCount: 32)
    }
    tx = derive("helper")
    rx = derive("host")
  }
  private func iv(_ seq: UInt64) throws -> Data {
    guard seq <= 9_007_199_254_740_991 else { throw Refusal.forbidden }
    return Data(repeating: 0, count: 4) + withUnsafeBytes(of: seq.bigEndian) { Data($0) }
  }
  package func close() {
    tx = nil
    rx = nil
  }

  package func open(_ record: Data) throws -> Data {
    do {
      guard let key = rx, record.count <= 262144 else { throw Refusal.forbidden }
      let msg = try JSONDecoder().decode(Envelope.self, from: record)
      // Require canonical envelope bytes including key order, avoiding
      // duplicate key, unexpected field and non-canonical base64 ambiguity.
      guard msg.seq == received + 1, !msg.body.isEmpty, msg.encoded == record else {
        throw Refusal.forbidden
      }
      let nonce = try iv(msg.seq)
      let box = try AES.GCM.SealedBox(
        nonce: AES.GCM.Nonce(data: nonce), ciphertext: msg.body, tag: msg.tag)
      let plain = try AES.GCM.open(box, using: key, authenticating: transcript + nonce)
      received = msg.seq
      return plain
    } catch {
      close()
      throw Refusal.forbidden
    }
  }
  package func seal(_ data: Data) throws -> Data {
    guard let key = tx, !data.isEmpty, data.count <= 262144 else { throw Refusal.forbidden }
    let nonce = try iv(sent + 1)
    let box = try AES.GCM.seal(
      data, using: key, nonce: AES.GCM.Nonce(data: nonce), authenticating: transcript + nonce)
    let bytes = Envelope(seq: sent + 1, body: box.ciphertext, tag: box.tag).encoded
    guard bytes.count <= 262144 else { throw Refusal.unavailable }
    sent += 1
    return withUnsafeBytes(of: UInt32(bytes.count).bigEndian) { Data($0) } + bytes
  }
}
