import AppKit
import CUADomain

// WindowServer returns front-to-back metadata. Only the target can supply pixels.
// Never use another window's title, application name or AX contents as evidence.
struct WindowLayer: Equatable {
  let id: CGWindowID
  let pid: pid_t
  let bounds: CGRect
  let layer: Int
  let alpha: CGFloat
  var onScreen = true

  enum Visibility: String { case visible, occluded, unknown }
  typealias Record = (WindowLayer, String)

  enum Association: Equatable {
    case axOnly
    case presentation(CGWindowID)
    case bound(WindowLayer)
    case metadataOnly
  }

  // Resolve the whole sample before publishing any AX token. An exact number
  // can identify a parked twin but cannot by itself prove screen placement.
  static func associations(_ records: [Record]?, pid: pid_t, peers: [CGRect?],
    numbers: [CGWindowID?]) throws -> [Association]
  {
    let claimed = numbers.compactMap { $0 }
    guard peers.count == numbers.count, !claimed.contains(kCGNullWindowID),
      Set(claimed).count == claimed.count else { throw WindowDiscovery.Conflict() }
    guard let records else { return Array(repeating: .axOnly, count: peers.count) }
    var byID = [CGWindowID: WindowLayer]()
    for (layer, _) in records {
      guard layer.pid == pid, layer.id != kCGNullWindowID,
        byID.updateValue(layer, forKey: layer.id) == nil else { throw WindowDiscovery.Conflict() }
    }
    let documents = byID.values.filter { $0.layer == 0 }
    return try peers.indices.map { index in
      if let number = numbers[index] {
        guard let layer = byID[number] else { throw WindowDiscovery.Conflict() }
        guard layer.layer == 0 else { return .metadataOnly }
        if layer.onScreen, let bounds = peers[index], bounds != layer.bounds {
          throw WindowDiscovery.Conflict()
        }
        return .bound(layer)
      }
      // Without an accepted AX mapping only a single AX window and a single
      // normal window can be paired independently of their titles or frames.
      guard let bounds = peers[index] else { return .metadataOnly }
      let matches = byID.values.filter { $0.bounds == bounds }
      guard !matches.isEmpty else { return .axOnly }
      guard matches.count == 1, let only = matches.first, only.layer == 0,
        !claimed.contains(only.id), peers.allSatisfy({ $0 != nil }),
        peers.filter({ $0 == bounds }).count == 1 else { return .metadataOnly }
      if peers.count == 1, documents.count == 1 { return .bound(only) }
      // A unique frame can suppress a duplicate display row. Never feed
      // this hint to screen placement, Space queries or input routing.
      return .presentation(only.id)
    }
  }

  // Titles can change during navigation. They never prove continuity of a window.
  static func unchanged(_ before: [Record], _ after: [Record]) -> Bool {
    sameLayers(before.map { $0.0 }, after.map { $0.0 })
  }

  static func sameLayers(_ before: [WindowLayer], _ after: [WindowLayer]) -> Bool {
    guard before.count == after.count else { return false }
    var byID = [CGWindowID: WindowLayer]()
    for row in before {
      guard row.id != kCGNullWindowID, byID.updateValue(row, forKey: row.id) == nil else { return false }
    }
    return after.allSatisfy { row in byID.removeValue(forKey: row.id) == row }
  }

  static func metadata(_ records: [Record], pid: pid_t, associated: Set<CGWindowID>,
    space: (CGWindowID) -> WindowSpace) throws -> [(WindowLayer, String, WindowSpace)]
  {
    var seen = Set<CGWindowID>()
    var result = [(WindowLayer, String, WindowSpace)]()
    for (row, name) in records where row.pid == pid {
      guard row.id != kCGNullWindowID, seen.insert(row.id).inserted else { throw Refusal.ambiguous }
      guard !associated.contains(row.id), row.bounds.isFiniteRect, !row.bounds.isEmpty,
        row.layer == 0 || row.onScreen else { continue }
      let status = space(row.id)
      if row.layer != 0 && status.current == false { continue }
      result.append((row, name, status))
    }
    return result
  }
}
