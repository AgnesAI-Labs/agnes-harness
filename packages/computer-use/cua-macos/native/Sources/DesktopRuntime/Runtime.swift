import Foundation

enum Selection { case text, before, after }

func selectionRange(
  _ needle: String, in value: String, selection: Selection,
  prefix: String = "", suffix: String = ""
) throws -> NSRange {
  let pattern = prefix + needle + suffix
  guard !needle.isEmpty, value.utf16.count <= 65536,
    let first = value.range(of: pattern, options: .literal),
    let last = value.range(of: pattern, options: [.literal, .backwards]),
    first == last, value.indices.contains(first.lowerBound),
    first.upperBound == value.endIndex || value.indices.contains(first.upperBound)
  else { throw Refusal.ambiguous }
  let range = try TextWrite.range(
    CFRange(
      location: NSRange(first, in: value).location + prefix.utf16.count,
      length: needle.utf16.count), in: value)
  switch selection {
  case .text: return range
  case .before: return NSRange(location: range.location, length: 0)
  case .after: return NSRange(location: NSMaxRange(range), length: 0)
  }
}

extension TextWrite {
  static func selection(_ p: Object, in text: String) throws -> NSRange {
    guard let query = p["text"] as? String, !query.isEmpty else { throw Refusal.forbidden }
    let prefix = p["prefix"] as? String ?? ""
    let suffix = p["suffix"] as? String ?? ""
    let selection: Selection
    switch p["selectionType"] as? String ?? "text" {
    case "text": selection = .text
    case "cursor_before": selection = .before
    case "cursor_after": selection = .after
    default: throw Refusal.forbidden
    }
    return try selectionRange(query, in: text, selection: selection, prefix: prefix, suffix: suffix)
  }
}
