import AppKit

struct PointerRequest {
  enum Space {
    case relative, pixel
  }

  static let clickHold = 0...5000
  static let dragDuration = 1...5000

  // Runtime policy, never part of the model's drag parameters. Check it
  // again when the release watcher decodes its private binding.
  struct DragTiming: Codable, Equatable {
    static let standard = Self(duration: 400, steps: 20)
    static let maxSteps = 240
    let duration, steps: Int

    var valid: Bool { dragDuration.contains(duration) && (1...Self.maxSteps).contains(steps) }
  }

  enum Endpoint: Equatable {
    case element(String)
    case point(Int, Int)
  }

  enum Button: String, Codable {
    case left, right, middle
    var cg: CGMouseButton { self == .left ? .left : self == .right ? .right : .center }
    var down: CGEventType {
      self == .left ? .leftMouseDown : self == .right ? .rightMouseDown : .otherMouseDown
    }
    var drag: CGEventType {
      self == .left ? .leftMouseDragged : self == .right ? .rightMouseDragged : .otherMouseDragged
    }
    var up: CGEventType {
      self == .left ? .leftMouseUp : self == .right ? .rightMouseUp : .otherMouseUp
    }
  }

  struct Press: Equatable {
    let button: Button
    let flags: CGEventFlags
    let count: Int
    let duration: Int
    let drag: DragTiming?
    let extended: Bool

    static let clickGap = 80

    var minimumTime: Int { duration * count + (count - 1) * Self.clickGap }

    func permitsTiming(interval: TimeInterval, first: DispatchTime? = nil, now: DispatchTime = .now()) -> Bool {
      guard count == 2 else { return true }
      guard interval.isFinite, interval > Double(duration + Self.clickGap) / 1000 else { return false }
      guard let first else { return true }
      return now >= first + .milliseconds(duration + Self.clickGap) && now < first + interval
    }

    fileprivate init(_ p: Object, drag: DragTiming? = nil) throws {
      guard let button = Button(rawValue: try p["mouseButton"] == nil ? "left" : p.string("mouseButton"))
      else { throw Refusal.forbidden }
      self.button = button
      flags = try HeldKey.flags((p["modifiers"] as? [String] ?? []).map(methodKey))
      count = try p["clickCount"] == nil ? 1 : p.number("clickCount")
      let hold = try p["holdMs"] == nil ? (button == .left ? 1 : 28) : p.number("holdMs")
      try demand((1...(button == .left ? 2 : 1)).contains(count))
      try demand(PointerRequest.clickHold.contains(hold))
      extended = p["holdMs"] != nil
      if let drag { try demand(drag.valid) }
      self.drag = drag
      duration = drag?.duration ?? hold
    }
  }

  enum Operation: Equatable {
    case move
    case scroll(dx: Int, dy: Int)
    case click(Press)
    case drag(Press, to: Endpoint)
  }

  let windowId: String?
  let snapshotId: String?
  let start: Endpoint
  let space: Space?
  let operation: Operation
  var pixel: Bool { space == .pixel }

  var press: Press? {
    switch operation {
    case .click(let press), .drag(let press, _): return press
    case .move, .scroll: return nil
    }
  }

  init(method: String, params p: Object, drag: DragTiming = .standard,
    resolvingWindowId: String? = nil) throws
  {
    guard let kind = CUAProtocol.Method(rawValue: method), kind.accepts(p) else { throw Refusal.forbidden }
    windowId = resolvingWindowId ?? p["windowId"] as? String
    snapshotId = p["snapshotId"] as? String
    let plane: Space = p["relative"] as? Bool == true ? .relative : .pixel
    func point(_ x: String, _ y: String) throws -> Endpoint {
      func coordinate(_ key: String) throws -> Int {
        // Absolute coordinates name a pixel in the delivered frame. Its
        // actual dimensions and mask are checked when resolving the hit.
        guard let n = p[key] as? NSNumber, n.doubleValue < 1456 else { throw Refusal.forbidden }
        return n.intValue
      }
      return .point(try coordinate(x), try coordinate(y))
    }
    switch kind {
    case .drag:
      space = plane
      start = try point("fromX", "fromY")
      let to = try point("toX", "toY")
      try demand(start != to)
      operation = .drag(try Press(p, drag: drag), to: to)
    case .scroll:
      space = plane
      start = try point("x", "y")
      guard let dx = p["deltaLinesX"] as? Int, let dy = p["deltaLinesY"] as? Int,
        dx != 0 || dy != 0 else { throw Refusal.forbidden }
      operation = .scroll(dx: dx, dy: dy)
    case .mouseMove, .click:
      if let id = p["elementId"] as? String {
        space = nil
        start = .element(id)
      } else {
        space = plane
        start = try point("x", "y")
      }
      operation = try kind == .mouseMove ? .move : .click(Press(p))
    default: throw Refusal.forbidden
    }
  }
}

extension FrameGeometry {
  func pointer(_ x: Int, _ y: Int, pixel: Bool, revealed: [CGRect]) throws -> CGPoint {
    guard bounds.isFiniteRect, !bounds.isEmpty else { throw Refusal.stale }
    if pixel {
      let center = CGPoint(x: CGFloat(x) + 0.5, y: CGFloat(y) + 0.5)
      guard (0..<width).contains(x), (0..<height).contains(y),
        revealed.filter({ $0.contains(center) }).count == 1
      else { throw Refusal.forbidden }
      return CGPoint(
        x: bounds.minX + center.x * bounds.width / CGFloat(width),
        y: bounds.minY + center.y * bounds.height / CGFloat(height))
    }
    try demand((0...999).contains(x) && (0...999).contains(y))
    return CGPoint(
      x: bounds.minX + floor(CGFloat(x) * bounds.width / 1000),
      y: bounds.minY + floor(CGFloat(y) * bounds.height / 1000))
  }
}
