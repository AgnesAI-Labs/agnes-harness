import CUADomain
import Foundation

// Wire.object has already checked JSON syntax, nesting depth, duplicate
// keys, and the portable numeric range. Do not let NSNumber bridge 1 to true.
indirect enum Field {
  case string, nonempty, boolean, null, json
  case literal(String), flag(Bool), number(Double?, Double?, Bool)
  case oneOf([Field]), array(Field), optional(Field)

  func matches(_ value: Any?) -> Bool {
    if case let .optional(field) = self { return value == nil || field.matches(value) }
    guard let value else { return false }
    switch self {
    case .string: return value is String
    case .nonempty: return (value as? String)?.isEmpty == false
    case .literal(let expected): return value as? String == expected
    case .boolean, .flag:
      guard let bit = value as? NSNumber, CFGetTypeID(bit) == CFBooleanGetTypeID() else { return false }
      if case let .flag(expected) = self { return bit.boolValue == expected }
      return true
    case let .number(minimum, maximum, integer):
      guard let n = value as? NSNumber, CFGetTypeID(n) == CFNumberGetTypeID() else { return false }
      let x = n.doubleValue
      return x.isFinite && x >= (minimum ?? -.infinity) && x <= (maximum ?? .infinity)
        && (!integer || Int(exactly: n) != nil)
    case .null: return value is NSNull
    case .array(let item): return (value as? [Any])?.allSatisfy { item.matches($0) } == true
    case .oneOf(let fields): return fields.contains { $0.matches(value) }
    case .json: return true
    case .optional: return false
    }
  }
}

func matches(_ params: Object, _ fields: [String: Field]) -> Bool {
  params.keys.allSatisfy { fields[$0] != nil } && fields.allSatisfy { $1.matches(params[$0]) }
}

extension Method {
  /// Cross-field restrictions shared with validateOperation in the TypeScript protocol.
  package func validCombination(_ p: Object) -> Bool {
    switch self {
    case .pressKey:
      let modifiers = (p["modifiers"] as? [String] ?? []).map { $0.lowercased() }
      switch (p["key"] as? String)?.lowercased() {
      case "v", "keyv": return !modifiers.contains { ["command", "ctrl", "control", "meta"].contains($0) }
      case "ins", "insert": return !modifiers.contains("shift")
      default: return true
      }
    case .wait: return (p["quietMs"] as? Int ?? 0) <= (p["timeoutMs"] as? Int ?? 0)
    case .scroll: return p["deltaLinesX"] as? Int != 0 || p["deltaLinesY"] as? Int != 0
    case .click: return p["clickCount"] as? Int != 2 || (p["mouseButton"] as? String ?? "left") == "left"
    case .drag:
      return p["fromX"] as? Double != p["toX"] as? Double || p["fromY"] as? Double != p["toY"] as? Double
    default: return true
    }
  }
}
