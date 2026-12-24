import Foundation

enum Selection { case text, before, after }

enum TextMatchFailure: String, Error {
  case notFound = "TEXT_NOT_FOUND"
  case ambiguous = "AMBIGUOUS_TEXT"
}

func selectionRange(
  _ needle: String, in value: String, selection: Selection,
  prefix: String = "", suffix: String = ""
) throws -> NSRange {
  // Keyboard commands share the range calculation, but cannot attest to selectText.
  do {
    return try literalSelection(needle, in: value, selection: selection, prefix: prefix, suffix: suffix)
  } catch is TextMatchFailure {
    throw Refusal.ambiguous
  }
}

private func literalSelection(
  _ needle: String, in value: String, selection: Selection, prefix: String, suffix: String
) throws -> NSRange {
  guard !needle.isEmpty, value.utf16.count <= 65536 else { throw Refusal.ambiguous }
  let pattern = prefix + needle + suffix
  guard pattern.utf16.count <= 65536 else { throw Refusal.ambiguous }
  let source = value as NSString
  let first = source.range(of: pattern, options: .literal)
  guard first.location != NSNotFound else { throw TextMatchFailure.notFound }
  func checked(_ match: NSRange) throws -> NSRange {
    let context = CFRange(location: match.location, length: match.length)
    guard (try? TextWrite.range(context, in: value)) != nil else { throw Refusal.ambiguous }
    return try TextWrite.range(
      CFRange(location: match.location + prefix.utf16.count, length: needle.utf16.count), in: value)
  }
  // Searching from both ends includes overlaps. Neither occurrence may split a grapheme.
  let last = source.range(of: pattern, options: [.literal, .backwards])
  if first != last {
    guard (try? checked(first)) != nil, (try? checked(last)) != nil else { throw Refusal.ambiguous }
    throw TextMatchFailure.ambiguous
  }
  let range = try checked(first)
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
    return try literalSelection(query, in: text, selection: selection, prefix: prefix, suffix: suffix)
  }
}
