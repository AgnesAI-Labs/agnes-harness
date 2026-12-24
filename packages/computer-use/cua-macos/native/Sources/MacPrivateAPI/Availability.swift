import Darwin
import Foundation

package struct PrivateAPIHost: Equatable {
  package let build: String
  package let arch: String
  package let wordSize: Int

  static func running() -> Self {
    #if arch(arm64)
      let arch = "arm64"
    #elseif arch(x86_64)
      let arch = "x86_64"
    #else
      let arch = "unknown"
    #endif
    var buffer = [CChar](repeating: 0, count: 256)
    var size = buffer.count
    let status = sysctlbyname("kern.osversion", &buffer, &size, nil, 0)
    let valid = status == 0 && size > 1 && size <= buffer.count && buffer[size - 1] == 0
    return Self(build: valid ? String(cString: buffer) : "", arch: arch, wordSize: MemoryLayout<Int>.size)
  }

  var supportedABI: Bool {
    !build.isEmpty && wordSize == 8 && (arch == "arm64" || arch == "x86_64")
  }
}

package enum PrivateSymbol: CaseIterable {
  case connection, spaces, display, displaySpaces, currentSpace, orderedIn
  case axWindow, postPID, localPoint, integerField
}

package enum PrivateMechanism {
  case order, membership, windowSpaces, displayCurrentSpace, displaySpaces
  case axIdentity, privatePID, publicPID, windowPointer, exactFocus
}

// The ABI allowlist and observed receipts are independent, both scoped to
// the exact tested host. Neither grants permission to operate on a target.
package struct PrivateAcceptance {
  enum Receipt: Hashable {
    case process(PrivateAvailability.Delivery), window(PrivateAvailability.Delivery), exactFocusL2
  }

  package let host: PrivateAPIHost
  package let mechanisms: Set<PrivateMechanism>
  let receipts: Set<Receipt>

  init(host: PrivateAPIHost, mechanisms: Set<PrivateMechanism>, receipts: Set<Receipt> = []) {
    self.host = host
    self.mechanisms = mechanisms
    self.receipts = receipts
  }
}

package struct PrivateAvailability {
  package enum Delivery { case skyLight, coreGraphics }
  package let host: PrivateAPIHost
  package let symbols: Set<PrivateSymbol>
  package let disabled: Set<PrivateMechanism>

  init(host: PrivateAPIHost, symbols: Set<PrivateSymbol>, disabled: Set<PrivateMechanism> = []) {
    self.host = host
    self.symbols = symbols
    self.disabled = disabled
  }

  package func canQuery(_ mechanism: PrivateMechanism) -> Bool {
    guard host.supportedABI, !disabled.contains(mechanism), symbols.contains(.connection) else { return false }
    switch mechanism {
    case .order: return symbols.contains(.orderedIn)
    case .membership: return canQuery(.windowSpaces) && canQuery(.displayCurrentSpace)
    case .windowSpaces: return !disabled.contains(.membership) && symbols.contains(.spaces)
    case .displayCurrentSpace:
      return !disabled.contains(.membership) && symbols.isSuperset(of: [.display, .currentSpace])
    case .displaySpaces: return symbols.contains(.displaySpaces)
    default: return false
    }
  }

  // Choose once from the resolved symbols. A disabled or unverified private
  // route must never select the public route in its place.
  private var pidRoute: (mechanism: PrivateMechanism, delivery: Delivery) {
    symbols.contains(.postPID) ? (.privatePID, .skyLight) : (.publicPID, .coreGraphics)
  }

  package func allows(_ mechanism: PrivateMechanism, _ proof: PrivateAcceptance?) -> Bool {
    guard host.supportedABI, let proof, proof.host == host else { return false }
    func accepted(_ item: PrivateMechanism) -> Bool {
      proof.mechanisms.contains(item) && !disabled.contains(item)
    }
    guard accepted(mechanism) else { return false }
    switch mechanism {
    case .axIdentity: return symbols.contains(.axWindow)
    case .exactFocus: return proof.receipts.contains(.exactFocusL2)
    case .privatePID, .publicPID, .windowPointer:
      let route = pidRoute
      guard accepted(route.mechanism), proof.receipts.contains(.process(route.delivery)) else { return false }
      if mechanism != .windowPointer { return mechanism == route.mechanism }
      return symbols.isSuperset(of: [.localPoint, .integerField]) && proof.receipts.contains(.window(route.delivery))
    default: return canQuery(mechanism)
    }
  }

  // Before first dispatch the caller must recheck permission. Public PID is
  // limited to an owned single-window sample with sheets and overlays ruled out.
  package func delivery(
    _ proof: PrivateAcceptance?, window: Bool, postAllowed: Bool, isolatedOwnedSample: Bool = false
  ) -> Delivery? {
    let route = pidRoute
    guard postAllowed, route.delivery != .coreGraphics || isolatedOwnedSample,
      allows(window ? .windowPointer : route.mechanism, proof) else { return nil }
    return route.delivery
  }
}
