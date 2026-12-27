import Foundation
import CUADomain

/// Serial work lane only. Never evict an accepted ID within a connection.
/// A timeout or a changed grant cannot be used to replay an operation.
package struct OperationLedger {
  private var seen = Set<UUID>()

  package init() {}

  package mutating func consume(_ operation: String) throws {
    guard let id = UUID(uuidString: operation), seen.count < 65536,
      seen.insert(id).inserted else { throw Refusal.invalidRequest }
  }
}
