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
    func query(_ suffix: String) -> UnsafeMutableRawPointer? {
      guard let sky else { return nil }
      return dlsym(sky, "SLS" + suffix) ?? dlsym(sky, "CGS" + suffix)
    }
    let symbols: [PrivateSymbol: UnsafeMutableRawPointer?] = [
      .axWindow: ax.flatMap { dlsym($0, "_AXUIElementGetWindow") },
      .connection: sky.flatMap { dlsym($0, "CGSMainConnectionID") },
      .orderedIn: query("WindowIsOrderedIn"),
      .spaces: query("CopySpacesForWindows"),
      .display: query("CopyManagedDisplayForWindow"),
      .displaySpaces: query("CopyManagedDisplaySpaces"),
      .currentSpace: query("ManagedDisplayGetCurrentSpace"),
      .postPID: sky.flatMap { dlsym($0, "SLEventPostToPid") },
      .localPoint: sky.flatMap { dlsym($0, "CGEventSetWindowLocation") },
      .integerField: sky.flatMap { dlsym($0, "SLEventSetIntegerValueField") },
    ]
    addresses = symbols.compactMapValues { $0 }
    availability = PrivateAvailability(host: .running(), symbols: Set(addresses.keys), disabled: disabled)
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
    guard id != kCGNullWindowID, availability.canQuery(.order) || availability.canQuery(.membership),
      let connection = load(.connection, Connection.self)?(), connection != 0 else { return (nil, nil, nil) }
    var ordered: Bool?
    var value = false
    if availability.canQuery(.order), load(.orderedIn, Order.self)?(connection, id, &value) == 0 {
      ordered = value
    }
    guard availability.canQuery(.membership),
      let key = load(.display, Display.self)?(connection, id)?.takeRetainedValue(),
      CFGetTypeID(key) == CFStringGetTypeID(), let name = key as? String, !name.isEmpty,
      let list = load(.spaces, Spaces.self)?(connection, 7, [NSNumber(value: id)] as CFArray)?.takeRetainedValue(),
      CFGetTypeID(list) == CFArrayGetTypeID()
    else { return (ordered, nil, nil) }
    return (ordered, list as? [NSNumber], load(.currentSpace, Current.self)?(connection, name as CFString))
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
