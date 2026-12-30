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
  case windowOwner, connectionPSN, processPID, setFrontProcess, postEventRecord
}

package enum PrivateMechanism {
  case order, membership, windowSpaces, displayCurrentSpace, displaySpaces
  case axIdentity, privatePID, publicPID, windowPointer, exactFocus, keyboard
}

// The ABI allowlist and observed receipts are independent, both scoped to
// the exact tested host. Neither grants permission to operate on a target.
package struct PrivateAcceptance {
  package enum KeyForm { case flags, sequence }

  // A process or pointer receipt cannot attest to the keyboard receiver.
  // Keep logical meaning and the resolved physical stroke together.
  package struct Stroke: Hashable {
    let pid: pid_t
    let launched: UInt64
    let window: UInt32
    let key: String
    let code: UInt16
    let flags: UInt64

    package init(pid: pid_t, launched: UInt64, window: UInt32, key: String, code: UInt16, flags: UInt64) {
      self.pid = pid
      self.launched = launched
      self.window = window
      self.key = key
      self.code = code
      self.flags = flags
    }
  }

  enum Receipt: Hashable {
    case process(PrivateAvailability.Delivery), window(PrivateAvailability.Delivery), exactFocusL2
    case keyboard(PrivateAvailability.Delivery, Stroke, KeyForm)
    // A delivery receipt alone says nothing about the application's command.
    case documentCreation(PrivateAvailability.Delivery, Stroke, KeyForm)
  }

  package let host: PrivateAPIHost
  package let mechanisms: Set<PrivateMechanism>
  let receipts: Set<Receipt>

  init(host: PrivateAPIHost, mechanisms: Set<PrivateMechanism>, receipts: Set<Receipt> = []) {
    self.host = host
    self.mechanisms = mechanisms
    self.receipts = receipts
  }

  // Only the read-only AX-to-CG window identity mapping is enabled here. It
  // needs a live symbol but no delivery receipt; input mechanisms remain off
  // until their own verified acceptance exists.
  package static func windowIdentity() -> PrivateAcceptance? {
    let host = PrivateAPIHost.running()
    guard host.supportedABI else { return nil }
    return PrivateAcceptance(host: host, mechanisms: [.axIdentity])
  }

  // App-scoped text and key pairs follow the application's own focus. This
  // grants neither window routing nor evidence for a specific AX shortcut.
  package static func applicationInput(host: PrivateAPIHost) -> PrivateAcceptance? {
    guard host.supportedABI else { return nil }
    return PrivateAcceptance(host: host, mechanisms: [.privatePID], receipts: [.process(.skyLight)])
  }

  // Window-directed pointer input selected only after a screenshot-authorized
  // CG window check, owner process validation and geometry revalidation.
  // The availability layer still requires the resolved symbols and post
  // permission; the caller must retain the exact window and lease checks.
  package static func windowTargetedInput() -> PrivateAcceptance? {
    let host = PrivateAPIHost.running()
    guard host.supportedABI else { return nil }
    let route: PrivateAvailability.Delivery = .skyLight
    return PrivateAcceptance(
      host: host, mechanisms: [.axIdentity, .privatePID, .windowPointer],
      receipts: [.process(route), .window(route)])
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
  package var usePublicApplicationInput: Bool {
    !symbols.contains(.postPID) && !disabled.contains(.publicPID)
  }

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
    case .keyboard: return false // Requires the exact stroke below.
    case .exactFocus:
      // A PID alone cannot establish ownership of the original window.
      return proof.receipts.contains(.exactFocusL2) && symbols.isSuperset(of: [
        .connection, .windowOwner, .connectionPSN, .processPID, .setFrontProcess, .postEventRecord,
      ])
    case .privatePID, .publicPID, .windowPointer:
      let route = pidRoute
      guard accepted(route.mechanism), proof.receipts.contains(.process(route.delivery)) else { return false }
      if mechanism != .windowPointer { return mechanism == route.mechanism }
      return symbols.isSuperset(of: [.localPoint, .integerField]) && proof.receipts.contains(.window(route.delivery))
    default: return canQuery(mechanism)
    }
  }

  package func keyboard(_ proof: PrivateAcceptance?, _ stroke: PrivateAcceptance.Stroke,
    postAllowed: Bool
  ) -> PrivateAcceptance.KeyForm? {
    guard stroke.pid > 1, stroke.launched > 0, stroke.window != 0, !stroke.key.isEmpty,
      let proof, proof.mechanisms.contains(.keyboard), !disabled.contains(.keyboard),
      allows(.axIdentity, proof),
      let route = delivery(proof, window: false, postAllowed: postAllowed)
    else { return nil }
    return [PrivateAcceptance.KeyForm.flags, .sequence].first {
      proof.receipts.contains(.keyboard(route, stroke, $0))
    }
  }

  package func confirmsCreation(_ proof: PrivateAcceptance, _ stroke: PrivateAcceptance.Stroke,
    _ form: PrivateAcceptance.KeyForm, postAllowed: Bool
  ) -> Bool {
    keyboard(proof, stroke, postAllowed: postAllowed) == form &&
      proof.receipts.contains(.documentCreation(pidRoute.delivery, stroke, form))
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
