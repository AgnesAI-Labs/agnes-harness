import Foundation
import CryptoKit

package enum Refusal: Error, Equatable {
  case unavailable, stale, controlLost, invalidRequest, ambiguous, forbidden, unconfirmed, cleanupFailed
}

package struct LeaseBusy: Error { package init() {} }

package typealias Object = [String: Any]

package func ref() -> String { UUID().uuidString }
package func sha(_ bytes: Data) -> String {
  SHA256.hash(data: bytes).map { String(format: "%02x", $0) }.joined()
}
package func short(_ value: String?) -> String {
  String(
    (value ?? "").unicodeScalars.filter { !CharacterSet.controlCharacters.contains($0) }.prefix(100)
  )
}

package func demand(_ condition: Bool) throws {
  guard condition else { throw Refusal.forbidden }
}
package extension Dictionary where Key == String, Value == Any {
  func string(_ key: String) throws -> String {
    guard let s = self[key] as? String, !s.isEmpty, s.utf8.count <= 4096,
      !s.unicodeScalars.contains(where: { CharacterSet.controlCharacters.contains($0) })
    else { throw Refusal.forbidden }
    return s
  }
  func number(_ key: String) throws -> Int {
    guard let n = self[key] as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
      let value = Int(exactly: n), value >= 0, value <= 9_007_199_254_740_991
    else { throw Refusal.forbidden }
    return value
  }
  func object(_ key: String) throws -> Object {
    guard let s = self[key] as? Object else { throw Refusal.forbidden }
    return s
  }
  func fields(_ required: Set<String>, _ optional: Set<String> = []) throws {
    let actual = Set(keys)
    try demand(required.isSubset(of: actual) && actual.isSubset(of: required.union(optional)))
  }
}

package extension CGRect {
  var isFiniteRect: Bool {
    [origin.x, origin.y, size.width, size.height].allSatisfy(\.isFinite) && size.width >= 0 && size.height >= 0
  }
}
