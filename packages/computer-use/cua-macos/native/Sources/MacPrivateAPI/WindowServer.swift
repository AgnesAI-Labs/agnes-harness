import ApplicationServices
import Darwin
import Foundation

// Symbol spellings and ABIs checked against DSH 9e7a095561 WindowSpaces,
// AXAccess and PIDEventPoster. Handles outlive every function pointer.
package final class WindowServerAPI {
  private typealias Connection = @convention(c) () -> UInt32
  private typealias Order = @convention(c) (UInt32, CGWindowID, UnsafeMutablePointer<Bool>) -> Int32
  private typealias Spaces = @convention(c) (UInt32, Int32, CFArray) -> Unmanaged<CFTypeRef>?
  private typealias Display = @convention(c) (UInt32, CGWindowID) -> Unmanaged<CFTypeRef>?
  private typealias Displays = @convention(c) (UInt32) -> Unmanaged<CFTypeRef>?
  private typealias Current = @convention(c) (UInt32, CFString) -> UInt64
  private typealias AXWindow = @convention(c) (AXUIElement, UnsafeMutablePointer<CGWindowID>) -> AXError
  private let skyLight: UnsafeMutableRawPointer?
  private let services: UnsafeMutableRawPointer?
  private let addresses: [PrivateSymbol: UnsafeMutableRawPointer]
  package let availability: PrivateAvailability

  package init(disabled: Set<PrivateMechanism> = []) {
    let sky = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LOCAL | RTLD_LAZY)
    let ax = dlopen("/System/Library/Frameworks/ApplicationServices.framework/ApplicationServices", RTLD_LOCAL | RTLD_LAZY)
    skyLight = sky
    services = ax
    addresses = Self.resolve(
      skyLight: { name in sky.flatMap { dlsym($0, name) } },
      services: { name in ax.flatMap { dlsym($0, name) } })
    availability = PrivateAvailability(host: .running(), symbols: Set(addresses.keys), disabled: disabled)
  }

  // Keep lookup scoped to each owned handle. Resolution alone never
  // authorizes an event function cast or dispatch.
  static func resolve<Address>(
    skyLight: (String) -> Address?, services: (String) -> Address?
  ) -> [PrivateSymbol: Address] {
    func query(_ suffix: String) -> Address? {
      skyLight("SLS" + suffix) ?? skyLight("CGS" + suffix)
    }
    let symbols: [PrivateSymbol: Address?] = [
      .axWindow: services("_AXUIElementGetWindow"),
      .connection: skyLight("CGSMainConnectionID"),
      .orderedIn: query("WindowIsOrderedIn"),
      .spaces: query("CopySpacesForWindows"),
      .display: query("CopyManagedDisplayForWindow"),
      .displaySpaces: query("CopyManagedDisplaySpaces"),
      .currentSpace: query("ManagedDisplayGetCurrentSpace"),
      .postPID: skyLight("SLEventPostToPid"),
      .localPoint: skyLight("CGEventSetWindowLocation"),
      .integerField: skyLight("SLEventSetIntegerValueField"),
      // DSH 9e7a095561 ExactWindowFocus, window-owner path only.
      // Probe availability without casting or invoking any focus function.
      .windowOwner: skyLight("SLSGetWindowOwner"),
      .connectionPSN: skyLight("SLSGetConnectionPSN"),
      .processPID: services("GetProcessPID"),
      .setFrontProcess: skyLight("SLPSSetFrontProcessWithOptions") ?? skyLight("_SLPSSetFrontProcessWithOptions"),
      .postEventRecord: skyLight("SLPSPostEventRecordTo"),
    ]
    return symbols.compactMapValues { $0 }
  }

  deinit {
    if let skyLight { dlclose(skyLight) }
    if let services { dlclose(services) }
  }

  private func load<T>(_ symbol: PrivateSymbol, _ type: T.Type) -> T? {
    addresses[symbol].map { unsafeBitCast($0, to: type) }
  }

  package func windowID(_ window: AXUIElement, accepted: PrivateAcceptance?) -> CGWindowID? {
    guard availability.allows(.axIdentity, accepted), let map = load(.axWindow, AXWindow.self) else { return nil }
    var id = kCGNullWindowID
    return map(window, &id) == .success && id != kCGNullWindowID ? id : nil
  }

  package func facts(_ id: CGWindowID) -> (ordered: Bool?, spaces: [NSNumber]?, current: UInt64?) {
    let order = availability.canQuery(.order)
    let spaces = availability.canQuery(.windowSpaces)
    let current = availability.canQuery(.displayCurrentSpace)
    guard id != kCGNullWindowID, order || spaces || current,
      let connection = load(.connection, Connection.self)?(), connection != 0 else { return (nil, nil, nil) }
    var ordered: Bool?
    var value = false
    if order, load(.orderedIn, Order.self)?(connection, id, &value) == 0 {
      ordered = value
    }
    var windowSpaces: [NSNumber]?
    if spaces,
      let list = load(.spaces, Spaces.self)?(connection, 7, [NSNumber(value: id)] as CFArray)?.takeRetainedValue(),
      CFGetTypeID(list) == CFArrayGetTypeID() {
      windowSpaces = list as? [NSNumber]
    }
    var displaySpace: UInt64?
    if current,
      let key = load(.display, Display.self)?(connection, id)?.takeRetainedValue(),
      CFGetTypeID(key) == CFStringGetTypeID(), let name = key as? String, !name.isEmpty,
      let space = load(.currentSpace, Current.self)?(connection, name as CFString), space > 0 {
      displaySpace = space
    }
    return (ordered, windowSpaces, displaySpace)
  }

  package func currentSpaces() -> [String: UInt64]? {
    guard availability.canQuery(.displaySpaces),
      let connection = load(.connection, Connection.self)?(), connection != 0,
      let raw = load(.displaySpaces, Displays.self)?(connection)?.takeRetainedValue(),
      CFGetTypeID(raw) == CFArrayGetTypeID(), let displays = raw as? [[String: Any]], !displays.isEmpty
    else { return nil }
    var result = [String: UInt64]()
    for display in displays {
      guard let name = display["Display Identifier"] as? String, !name.isEmpty, result[name] == nil,
        let current = display["Current Space"] as? [String: Any],
        let number = current["ManagedSpaceID"] as? NSNumber,
        CFGetTypeID(number) == CFNumberGetTypeID(), let id = UInt64(number.stringValue), id > 0
      else { return nil }
      result[name] = id
    }
    return result
  }
}

extension WindowServerAPI {
  // DSH 9e7a095561 PIDEventPoster.swift, SkyLight C function signatures.
  private typealias PostPID = @convention(c) (pid_t, CGEvent) -> Void
  private typealias LocalPoint = @convention(c) (CGEvent, CGFloat, CGFloat) -> Void
  private typealias IntegerField = @convention(c) (CGEvent, UInt32, Int64) -> Void

  private var eventRouter: PIDEventRouter<CGEvent> {
    PIDEventRouter(availability: availability, duplicate: { $0.copy() },
      privatePost: {
        guard let post = self.load(.postPID, PostPID.self) else { return nil }
        // Prepared events may outlive the server reference at the call site.
        return { pid, event in withExtendedLifetime(self) { post(pid, event) } }
      },
      publicPost: { pid, event in event.postToPid(pid) },
      localPoint: {
        guard let set = self.load(.localPoint, LocalPoint.self) else { return nil }
        return { event, x, y in set(event, x, y) }
      },
      integerField: {
        guard let set = self.load(.integerField, IntegerField.self) else { return nil }
        return { event, key, value in set(event, key, value) }
      },
      permitted: { CGPreflightPostEventAccess() },
      uptime: { DispatchTime.now().uptimeNanoseconds })
  }

  package func prepareProcess(
    _ events: [CGEvent], pid: pid_t, accepted: PrivateAcceptance?,
    postAllowed: Bool, isolatedOwnedSample: Bool = false
  ) -> [PreparedPIDEvent]? {
    eventRouter.prepare(events.map { .init($0) }, pid: pid, accepted: accepted,
      postAllowed: postAllowed, isolatedOwnedSample: isolatedOwnedSample)
  }

  package func prepareWindow(
    _ events: [WindowPointerEvent], pid: pid_t, windowID: CGWindowID, bounds: CGRect,
    accepted: PrivateAcceptance?, postAllowed: Bool, isolatedOwnedSample: Bool = false
  ) -> [PreparedPIDEvent]? {
    withExtendedLifetime(self) {
      eventRouter.prepare(events.map(\.input), pid: pid, window: (windowID, bounds), accepted: accepted,
        postAllowed: postAllowed, isolatedOwnedSample: isolatedOwnedSample)
    }
  }
}
