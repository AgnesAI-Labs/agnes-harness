import AppKit
import Darwin

// The same read-only WindowServer queries used by DSH WindowSpaces.swift
// (DeepSeek, 9e7a095561). This bridge never switches Spaces or posts input.
struct WindowSpace {
  let current: Bool?
  let orderedIn: Bool?

  // A window can be displayed on its own Space while off the user's screen.
  // A Stage Manager thumbnail needs separate full-size proof.
  func displayed(onScreen: Bool, stageManager: Bool) -> Bool {
    !stageManager && orderedIn == true && current == onScreen
  }

  static var stageManager: Bool {
    UserDefaults(suiteName: "com.apple.WindowManager")?.bool(forKey: "GloballyEnabled") == true
  }

  static func membership(_ spaces: [NSNumber]?, displaySpace: UInt64) -> Bool? {
    guard displaySpace > 0, let spaces else { return nil }
    var found = false
    var known = false
    for number in spaces {
      guard CFGetTypeID(number) == CFNumberGetTypeID(),
        let id = UInt64(number.stringValue) else { return nil }
      if id == 0 { continue }
      known = true
      if id == displaySpace { found = true }
    }
    return known ? found : nil
  }

  static func read(_ id: CGWindowID) -> Self {
    guard id != kCGNullWindowID, let api, let connection = api.connection?(), connection != 0 else {
      return Self(current: nil, orderedIn: nil)
    }
    var ordered = false
    let status = api.order?(connection, id, &ordered)
    return Self(current: api.membership(connection, id), orderedIn: status == 0 ? ordered : nil)
  }

  // Load functions once. Display and window facts must be sampled together on each use.
  private static let api = SkyLight()
}

private final class SkyLight {
  typealias Connection = @convention(c) () -> UInt32
  typealias Order = @convention(c) (UInt32, CGWindowID, UnsafeMutablePointer<Bool>) -> Int32
  typealias Spaces = @convention(c) (UInt32, Int32, CFArray) -> Unmanaged<CFTypeRef>?
  typealias Display = @convention(c) (UInt32, CGWindowID) -> Unmanaged<CFTypeRef>?
  typealias Current = @convention(c) (UInt32, CFString) -> UInt64

  private let handle: UnsafeMutableRawPointer
  let connection: Connection?
  let order: Order?
  private let spaces: Spaces?
  private let display: Display?
  private let current: Current?

  init?() {
    guard let handle = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight",
      RTLD_LOCAL | RTLD_LAZY) else { return nil }
    self.handle = handle
    func query<T>(_ suffix: String) -> T? {
      guard let symbol = dlsym(handle, "SLS" + suffix) ?? dlsym(handle, "CGS" + suffix) else { return nil }
      return unsafeBitCast(symbol, to: T.self)
    }
    connection = query("MainConnectionID")
    order = query("WindowIsOrderedIn")
    spaces = query("CopySpacesForWindows")
    display = query("CopyManagedDisplayForWindow")
    current = query("ManagedDisplayGetCurrentSpace")
  }

  deinit { dlclose(handle) }

  func membership(_ connection: UInt32, _ id: CGWindowID) -> Bool? {
    // The mask covers all Spaces. Passing multiple windows would union their memberships.
    guard let current,
      let key = display?(connection, id)?.takeRetainedValue(),
      CFGetTypeID(key) == CFStringGetTypeID(), let name = key as? String, !name.isEmpty,
      let list = spaces?(connection, 7, [NSNumber(value: id)] as CFArray)?.takeRetainedValue(),
      CFGetTypeID(list) == CFArrayGetTypeID() else { return nil }
    return WindowSpace.membership(list as? [NSNumber], displaySpace: current(connection, name as CFString))
  }
}
