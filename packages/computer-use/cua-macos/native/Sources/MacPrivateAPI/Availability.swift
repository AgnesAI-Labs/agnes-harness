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
  case order, membership, displaySpaces, axIdentity, privatePID, publicPID, windowPointer, exactFocus
}

// A release decision is scoped to one tested build and ABI. It conveys no
// permission to operate on a particular application or foreground window.
package struct PrivateAcceptance {
  package let host: PrivateAPIHost
  package let mechanisms: Set<PrivateMechanism>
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
    case .membership: return symbols.isSuperset(of: [.spaces, .display, .currentSpace])
    case .displaySpaces: return symbols.contains(.displaySpaces)
    default: return false
    }
  }

  package func allows(_ mechanism: PrivateMechanism, _ proof: PrivateAcceptance?) -> Bool {
    guard host.supportedABI, let proof, proof.host == host, !disabled.contains(mechanism),
      proof.mechanisms.contains(mechanism) else { return false }
    switch mechanism {
    case .axIdentity: return symbols.contains(.axWindow)
    case .privatePID: return symbols.contains(.postPID)
    case .publicPID, .exactFocus: return true
    case .windowPointer: return symbols.isSuperset(of: [.localPoint, .integerField])
    default: return canQuery(mechanism)
    }
  }

  package func delivery(_ proof: PrivateAcceptance?, window: Bool) -> Delivery? {
    guard !window || allows(.windowPointer, proof) else { return nil }
    if symbols.contains(.postPID) { return allows(.privatePID, proof) ? .skyLight : nil }
    return allows(.publicPID, proof) ? .coreGraphics : nil
  }
}
