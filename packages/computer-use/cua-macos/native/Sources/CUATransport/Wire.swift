import CUADomain
import Foundation

// Foundation accepts duplicate keys. Inspect structural tokens before decoding,
// including escaped key spellings. JSONSerialization remains the syntax parser.
package enum Wire {
  package static let version = 2
  // DesktopApproval returns the target, while the mode and revision belong
  // to the signed v4 frame. Retain only that frame during synchronous
  // selection. Re-decoding the same bytes for LaunchIntent is permitted.
  package final class SelectionFrame {
    package init() {}
    package private(set) var bytes: Data?
    package func record(_ data: Data) throws {
      try demand(bytes == nil || bytes == data)
      bytes = data
    }
  }
  @TaskLocal package static var selection: SelectionFrame?

  package static func object(_ data: Data) throws -> Object {
    try demand((1...262144).contains(data.count) && String(data: data, encoding: .utf8) != nil)
    let bytes = Array(data)
    var stack = [Set<String>]()
    var i = 0
    while i < bytes.count {
      let start = i
      let b = bytes[i]
      i += 1
      switch b {
      case 123, 91:
        try demand(stack.count < 40)
        stack.append([])
      case 125, 93:
        try demand(stack.popLast() != nil)
      case 34:
        while i < bytes.count && bytes[i] != 34 {
          if bytes[i] == 92 { i += 1 }
          i += 1
        }
        try demand(i < bytes.count)
        i += 1
        let end = i
        while i < bytes.count && [9, 10, 13, 32].contains(bytes[i]) { i += 1 }
        if i < bytes.count && bytes[i] == 58 {
          let name = try JSONDecoder().decode(String.self, from: Data(bytes[start..<end]))
          try demand(!stack.isEmpty && !["constructor", "__proto__", "prototype"].contains(name))
          try demand(stack[stack.count - 1].insert(name).inserted)
        }
      case 45, 48...57:
        while i < bytes.count
          && ((48...57).contains(bytes[i]) || [43, 45, 46, 69, 101].contains(bytes[i]))
        { i += 1 }
        let token = String(decoding: bytes[start..<i], as: UTF8.self)
        guard let n = Double(token), abs(n) <= 9_007_199_254_740_991,
          n.rounded() != n || String(Int(n)) == token
        else { throw Refusal.forbidden }
      default: break
      }
    }
    guard stack.isEmpty, let value = try JSONSerialization.jsonObject(with: data) as? Object else {
      throw Refusal.forbidden
    }
    if let selection, value["signature"] != nil, value["grantRevision"] != nil {
      try selection.record(data)
    }
    return value
  }
  package static func request(_ data: Data, _ seq: Int) throws -> (Object, Object, Object) {
    let request = try object(data)
    try request.fields(["kind", "header", "payload"])
    let h = try request.object("header")
    let p = try request.object("payload")
    let method = try h.string("method")
    let id = try h.string("requestId")
    var header: Set<String> = ["v", "method", "requestId", "connection", "seq", "timeoutMs"]
    if !["open", "hello", "ping"].contains(method) { header.insert("leaseId") }
    try h.fields(header, ["cancel", "revoke"].contains(method) ? ["actionId"] : [])
    try demand(request["kind"] as? String == "request")
    let timeout = try h.number("timeoutMs")
    guard try h.number("v") == version, try h.number("seq") == seq, (1...30000).contains(timeout),
      h["actionId"] as? String == p["actionId"] as? String
    else { throw Refusal.forbidden }
    switch method {
    case "hello":
      if seq == 1 {
        try p.fields([
          "min", "max", "challenge", "role", "helperBuild", "manifestDigest", "contractSha256",
        ])
        let challenge = try p.string("challenge")
        try demand(
          challenge.utf8.count == 64 && challenge.allSatisfy { $0.isASCII && $0.isHexDigit })
      } else {
        try demand(seq == 2)
        try p.fields(["proof"])
      }
    case "turn.begin", "turn.end", "feedback.preference", "feedback.keepAlive":
      let preference = method == "turn.begin" || method == "feedback.preference"
      try p.fields(preference ? ["turn", "animation"] : ["turn"])
      let turn = try p.string("turn")
      try demand(turn.utf16.count <= 1024 && !turn.contains { $0.isWhitespace || $0 == "/" || $0 == "\\" })
      if preference {
        guard let value = p["animation"] as? NSNumber, CFGetTypeID(value) == CFBooleanGetTypeID()
        else { throw Refusal.forbidden }
      }
    case "open", "ping", "close", "cancel", "revoke", "operate":
      break
    default: throw Refusal.forbidden
    }
    return (h, p, ["kind": "response", "requestId": id, "seq": seq, "ok": true])
  }
}
