import AppKit
import UniformTypeIdentifiers

// Lives only in the short-lived clipboard owner. No snapshot bytes, types,
// exceptions or change counts cross its anonymous socket.
final class Clipboard {
  static let owner = NSPasteboard.PasteboardType("ai.agnes.cua.paste-owner")
  enum Cleanup: UInt8 {
    case restored = 4
    case superseded, failed
  }

  // Once written, an NSPasteboardItem may reflect later in-place edits.
  // Keep the comparison bytes separate from every object given to AppKit.
  struct Flavor {
    let type: NSPasteboard.PasteboardType
    let bytes: Data
  }

  // The watcher still accepts only text. Preparing an HTML item requires
  // both reviewed representations and never invokes a renderer or importer.
  struct Payload {
    enum Style { case bold, italic }
    let text: String
    let style: Style?
    private let html: Data?

    init(text: String) throws {
      try TextWrite.validate(text)
      self.text = text
      style = nil
      html = nil
    }

    init(html: String, approvedText: String) throws {
      try TextWrite.validate(html)
      try TextWrite.validate(approvedText)
      // Accept a single static run. Construct the only legal markup from
      // the approved literal, including escapes that adjoin combining marks.
      var escaped = ""
      var previous: Unicode.Scalar = "\n"
      for scalar in approvedText.unicodeScalars {
        // HTML collapses adjacent spaces and trims them at line boundaries.
        if scalar == " " || scalar == "\n" {
          guard previous != " ", previous != "\n" else { throw Refusal.forbidden }
        }
        previous = scalar
        switch scalar {
        case "&": escaped += "&amp;"
        case "<": escaped += "&lt;"
        case ">": escaped += "&gt;"
        case "\n": escaped += "<br>"
        case "\u{fffc}": throw Refusal.forbidden
        default: escaped.unicodeScalars.append(scalar)
        }
      }
      guard previous != " ", previous != "\n", let tag = ["b", "strong", "i", "em"].first(where: {
        TextWrite.matches(html, "<\($0)>\(escaped)</\($0)>")
      }) else { throw Refusal.forbidden }
      text = approvedText
      style = tag == "b" || tag == "strong" ? .bold : .italic
      self.html = Data(html.utf8)
    }

    func item(marker: Data) -> [Flavor] {
      var flavors = [Flavor(type: Clipboard.owner, bytes: marker)]
      if let html { flavors.append(Flavor(type: .html, bytes: html)) }
      flavors.append(Flavor(type: .string, bytes: Data(text.utf8)))
      return flavors
    }
  }

  private typealias Snapshot = [[Flavor]]

  private static func materialize(_ flavors: [Flavor]) throws -> NSPasteboardItem {
    let item = NSPasteboardItem()
    for flavor in flavors {
      guard item.setData(flavor.bytes, forType: flavor.type) else { throw Refusal.unavailable }
    }
    guard item.types == flavors.map(\.type),
      flavors.allSatisfy({ item.data(forType: $0.type) == $0.bytes })
    else { throw Refusal.unavailable }
    return item
  }

  private let board: NSPasteboard
  private let saved: Snapshot
  private let restoreItems: [NSPasteboardItem]
  private let initial: Int
  private let token = Data(UUID().uuidString.utf8)
  private var attempted = false
  private var generation: Int?
  private var published: [Flavor]?
  private var settled: Cleanup?

  // A denied read may look like an empty board. Never clear on that basis,
  // or trigger an interactive privacy prompt during a focused operation.
  static var permitted: Bool {
    if #available(macOS 15.4, *) { return NSPasteboard.general.accessBehavior == .alwaysAllow }
    return true
  }

  init(_ board: NSPasteboard) throws {
    self.board = board
    initial = board.changeCount
    guard initial >= 0, let items = board.pasteboardItems, items.count <= 16,
      let types = board.types
    else { throw Refusal.unavailable }
    saved = try Self.snapshot(items.map(\.types), advertised: types) { index, format in
      items[index].data(forType: format)
    }
    restoreItems = try saved.map(Self.materialize)
    guard board.changeCount == initial else { throw Refusal.stale }
  }

  // AppKit also advertises legacy pasteboard names at board level. Only
  // accept aliases that resolve to a declared type present on an item.
  private static func matches(_ advertised: [NSPasteboard.PasteboardType],
    formats: Set<NSPasteboard.PasteboardType>) -> Bool {
    guard advertised.count <= 16 * 32 else { return false }
    let names = Set(advertised)
    guard formats.isSubset(of: names) else { return false }
    return names.subtracting(formats).allSatisfy { name in
      guard let type = UTType(tag: name.rawValue, tagClass: .init(rawValue: "com.apple.nspboard-type"),
        conformingTo: nil), type.isDeclared else { return false }
      return formats.contains(.init(type.identifier))
    }
  }

  // Check the complete inventory before asking any owner to supply data.
  // A board-level representation missing from the items cannot be restored.
  static func snapshot(_ items: [[NSPasteboard.PasteboardType]], advertised: [NSPasteboard.PasteboardType],
    data: (Int, NSPasteboard.PasteboardType) -> Data?
  ) throws -> [[Flavor]] {
    guard items.count <= 16 else { throw Refusal.unavailable }
    for formats in items {
      guard (1...32).contains(formats.count), Set(formats).count == formats.count,
        !formats.contains(owner),
        !formats.contains(where: {
          let name = $0.rawValue.lowercased()
          return ["concealed", "transient", "autogenerated", "promise"].contains {
            name.contains($0)
          }
        })
      else { throw Refusal.unavailable }
    }
    guard matches(advertised, formats: Set(items.joined())) else { throw Refusal.unavailable }
    var remaining = 32 * 1024 * 1024
    return try items.enumerated().map { index, formats in
      try formats.map { format in
        guard let bytes = data(index, format), bytes.count <= remaining
        else { throw Refusal.unavailable }
        remaining -= bytes.count
        return Flavor(type: format, bytes: bytes.withUnsafeBytes { Data($0) })
      }
    }
  }

  // A pasteboard owner can update a flavor without advancing changeCount.
  private func unchanged(_ snapshot: Snapshot, at count: Int) -> Bool {
    guard board.changeCount == count, let items = board.pasteboardItems,
      items.count == snapshot.count, let types = board.types,
      Self.matches(types, formats: Set(snapshot.joined().map(\.type)))
    else { return false }
    for (item, flavors) in zip(items, snapshot) {
      guard item.types == flavors.map(\.type),
        flavors.allSatisfy({ item.data(forType: $0.type) == $0.bytes })
      else { return false }
    }
    return board.changeCount == count
  }

  func publish(_ text: String, beforeClear: () throws -> Void = {}) throws {
    try publish(text, valid: { true }, beforeClear: beforeClear)
  }

  func publish(_ text: String, valid: () -> Bool, beforeClear: () throws -> Void) throws {
    guard !attempted, settled == nil else { throw Refusal.stale }
    attempted = true
    let flavors = try Payload(text: text).item(marker: token)
    let marker = [Flavor(type: Self.owner, bytes: token)]
    let item = try Self.materialize(marker)
    guard unchanged(saved, at: initial) else { throw Refusal.stale }
    try beforeClear()
    guard valid() else { throw Refusal.stale }
    // The owner may have edited any format during the executor handshake
    // or the permission probe. Leave only the cheap lease check after it.
    // No public API makes this final comparison and the clear atomic.
    guard unchanged(saved, at: initial) else {
      settled = .superseded
      throw Refusal.stale
    }
    guard valid(), board.changeCount == initial else { throw Refusal.stale }
    let count = board.prepareForNewContents(with: .currentHostOnly)
    guard count == initial &+ 1 else {
      settled = .failed
      throw Refusal.unconfirmed
    }
    generation = count
    // Claim this generation before the cancellation check. If stopped here
    // cleanup can prove ownership without publishing the reviewed text.
    guard empty(at: count) else { throw Refusal.stale }
    published = marker
    guard board.writeObjects([item]), owns else { throw Refusal.unconfirmed }
    guard valid(), owns else { throw Refusal.stale }
    for flavor in flavors.dropFirst() {
      guard board.setData(flavor.bytes, forType: flavor.type) else { throw Refusal.unconfirmed }
    }
    published = flavors
    guard owns else { throw Refusal.unconfirmed }
  }

  private func empty(at count: Int) -> Bool {
    guard board.changeCount == count, let items = board.pasteboardItems else {
      settled = board.changeCount == count ? .failed : .superseded
      return false
    }
    guard items.isEmpty, board.changeCount == count else {
      settled = .superseded
      return false
    }
    return true
  }

  static func ownershipLoss(_ published: [Flavor], types: [NSPasteboard.PasteboardType],
    data: (NSPasteboard.PasteboardType) -> Data?
  ) -> Cleanup? {
    guard let marker = published.first, marker.type == owner, data(owner) == marker.bytes
    else { return .failed }
    guard types == published.map(\.type) else { return .superseded }
    for flavor in published.dropFirst() {
      guard let actual = data(flavor.type) else { return .failed }
      guard actual == flavor.bytes else { return .superseded }
    }
    return nil
  }

  var owns: Bool {
    guard settled == nil, let generation, let published else { return false }
    // Loss is terminal even if the same bytes reappear before cleanup.
    guard board.changeCount == generation, let items = board.pasteboardItems,
      items.count == 1, let item = items.first, let advertised = board.types
    else {
      settled = board.changeCount == generation ? .failed : .superseded
      return false
    }
    let loss = Self.ownershipLoss(published, types: item.types, data: item.data(forType:))
    guard board.changeCount == generation else {
      settled = .superseded
      return false
    }
    if let loss {
      settled = loss
      return false
    }
    guard Self.matches(advertised, formats: Set(published.map(\.type))) else {
      settled = .superseded
      return false
    }
    return true
  }

  func finish(exclusive: () -> Bool = { true }) -> Cleanup {
    if let settled { return settled }
    let result = restoreIfOwned(exclusive: exclusive)
    settled = result
    return result
  }

  private func restoreIfOwned(exclusive: () -> Bool) -> Cleanup {
    guard let generation else { return .restored }
    guard board.changeCount == generation else { return .superseded }
    // Even a newly empty board is not ownership proof after a failed
    // publication. Without the marker leave it untouched and isolate.
    guard owns, exclusive(), board.changeCount == generation
    else { return settled ?? (board.changeCount == generation ? .failed : .superseded) }
    let count = board.prepareForNewContents(with: .currentHostOnly)
    guard count == generation &+ 1 else { return .failed }
    guard exclusive(), empty(at: count) else { return settled ?? .failed }
    guard restoreItems.isEmpty || board.writeObjects(restoreItems), unchanged(saved, at: count)
    else { return board.changeCount == count ? .failed : .superseded }
    return .restored
  }
}
