import AppKit
import MacPrivateAPI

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

  // A cover may move between samples. Both placements must still identify
  // the same full-size window, with independent ordering and Space evidence.
  func satisfiesShow(listed: WindowPlacement, current: WindowPlacement, stageManager: Bool) -> Bool {
    guard let id = listed.id, id == current.id else { return false }
    return displayed(onScreen: true, stageManager: stageManager)
  }

  static func currentDisplays() throws -> [String: UInt64] {
    guard let result = api.currentSpaces() else { throw Refusal.unavailable }
    return result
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
    let facts = api.facts(id)
    let current = facts.current.flatMap { membership(facts.spaces, displaySpace: $0) }
    return Self(current: current, orderedIn: facts.ordered)
  }

  private static let api = WindowServerAPI()
}
