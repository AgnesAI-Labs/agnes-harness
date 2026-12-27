import AppKit
import Foundation

struct AnimatorGesture: Decodable {
  let kind: String
  let count: Int?
  let holdMs: Int?
  let toX: Double?
  let toY: Double?
  let durationMs: Int?
}

struct AnimatorInstruction: Decodable {
  let id: Int
  let method: String
  let owner: String?
  let window: String?
  let x: Double?
  let y: Double?
  let gesture: AnimatorGesture?
}

/// Runs private Host instructions over standard input and answers one JSON line per instruction.
@MainActor final class AnimatorRunner {
  private let reply: ([String: Any]) -> Void
  init(reply: @escaping ([String: Any]) -> Void) { self.reply = reply }

  func accept(_ line: String) {
    let data = Data(line.utf8)
    guard let instruction = try? JSONDecoder().decode(AnimatorInstruction.self, from: data) else {
      if let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
        let id = raw["id"] as? Int
      {
        reply(["id": id, "error": "Unknown method, or a missing or invalid field."])
      } else {
        fputs("agh-cua-animator: ignored a line without a numeric id.\n", stderr)
      }
      return
    }
    let id = instruction.id
    switch instruction.method {
    case "light":
      guard let owner = instruction.owner, let window = instruction.window.flatMap(UInt32.init) else { break }
      WindowOverlay.shared.light(window, owner: owner)
      reply(["id": id])
      return
    case "point":
      guard let owner = instruction.owner,
        let window = instruction.window.flatMap(UInt32.init),
        let x = instruction.x, x.isFinite, let y = instruction.y, y.isFinite,
        let gesture = Self.gesture(instruction.gesture)
      else { break }
      WindowOverlay.shared.showPoint(
        window, at: CGPoint(x: x, y: y), gesture: gesture, owner: owner, sequence: id)
      reply(["id": id])
      return
    case "clear":
      guard let owner = instruction.owner else { break }
      WindowOverlay.shared.clear(owner: owner)
      reply(["id": id])
      return
    case "clearAll":
      WindowOverlay.shared.dismiss()
      reply(["id": id])
      return
    default: break
    }
    reply(["id": id, "error": "Unknown method, or a missing or invalid field."])
  }

  private static func gesture(_ value: AnimatorGesture?) -> OverlayGesture? {
    guard let value else { return nil }
    switch value.kind {
    case "move": return .move
    case "click":
      guard let count = value.count, (1...2).contains(count), let hold = value.holdMs, (0...600_000).contains(hold)
      else { return nil }
      return .click(count: count, hold: hold)
    case "drag":
      guard let toX = value.toX, toX.isFinite, let toY = value.toY, toY.isFinite,
        let duration = value.durationMs, (0...600_000).contains(duration)
      else { return nil }
      return .drag(to: CGPoint(x: toX, y: toY), milliseconds: duration)
    default: return nil
    }
  }
}

@main private enum AnimatorMain {
  @MainActor static func main() {
    signal(SIGPIPE, SIG_IGN)
    let application = NSApplication.shared
    application.setActivationPolicy(.accessory)
    let output = FileHandle.standardOutput
    let outputLock = NSLock()
    func write(_ answer: [String: Any]) {
      guard var line = try? JSONSerialization.data(withJSONObject: answer) else { return }
      line.append(0x0A)
      outputLock.withLock { _ = try? output.write(contentsOf: line) }
    }
    let runner = AnimatorRunner(reply: write)
    DispatchQueue.global(qos: .userInitiated).async {
      while let line = readLine(strippingNewline: true) {
        DispatchQueue.main.async { MainActor.assumeIsolated { runner.accept(line) } }
      }
      // Closing standard input ends this process and every overlay it owns.
      exit(0)
    }
    application.run()
  }
}
