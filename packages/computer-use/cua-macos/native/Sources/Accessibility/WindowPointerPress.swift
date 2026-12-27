import AppKit
import MacPrivateAPI

// The signed watch binding carries geometry, never an allowlist or a
// posting capability. Both processes must independently admit this route.
struct PointerWindow: Codable, Equatable {
  let number: CGWindowID
  let bounds: CGRect

  func contains(_ point: CGPoint) -> Bool {
    number != kCGNullWindowID && bounds.isFiniteRect && bounds.size.width > 0 && bounds.size.height > 0
      && bounds.contains(point) && point.x - bounds.minX < bounds.width
      && point.y - bounds.minY < bounds.height
  }
}

final class WindowPointerPress {
  struct Approval {
    let accepted: PrivateAcceptance
    let button: PointerRequest.Button
    let dragging: Bool
    let flags: UInt64
    let clicks: Int
  }

  // No host has passed the actual receiver, focus, effect and release
  // matrix yet. A tracking or PID receipt alone never enables a press.
  private static let approvals: [Approval] = []

  struct Step: Equatable {
    let type: CGEventType
    let point: CGPoint
  }

  private let events: [(Step, () -> Bool)]
  private let releasing: Bool
  private var next = 0
  private var stopped = false

  static func prepare(_ config: KeyWatch.Binding, releasing: Bool) throws -> WindowPointerPress? {
    guard let pair = config.pointer, pair.window != nil else { return nil }
    guard !approvals.isEmpty else { throw Refusal.unavailable }
    let server = WindowServerAPI()
    return try WindowPointerPress(config, releasing: releasing, availability: server.availability,
      approvals: approvals, postAllowed: CGPreflightPostEventAccess()) { steps, window, proof in
      // Retain the original object independently in the watcher. A
      // recycled number in the same process must not receive cleanup.
      let app = AXUIElementCreateApplication(config.target)
      guard config.current, let original = try app.checkedElement(kAXFocusedWindowAttribute),
        original.belongs(to: config.target), original.bounds == window.bounds,
        server.windowID(original, accepted: proof) == window.number else { throw Refusal.stale }
      let inputs = try steps.map { step in
        let event = try pair.event(step.type, at: step.point, tag: config.tag)
        return WindowPointerEvent(event, group: config.tag,
          number: pair.button == .left && pair.drag == nil ? 3 : nil, drag: pair.drag != nil)
      }
      guard let handles = server.prepareWindow(inputs, pid: config.target, windowID: window.number,
        bounds: window.bounds, accepted: proof, postAllowed: CGPreflightPostEventAccess()),
        handles.allSatisfy({ $0.delivery == .skyLight }),
        Set(handles.map(ObjectIdentifier.init)).count == steps.count
      else { throw Refusal.unavailable }
      return handles.map { handle in
        {
          // A move or focus change stops ordinary input. Only cleanup
          // may outlive it, on the same retained AX object and PID.
          guard config.current, !releasing || server.windowID(original, accepted: proof) == window.number,
            config.current else { return false }
          return handle.post(postAllowed: CGPreflightPostEventAccess())
        }
      }
    }
  }

  // The worker can only post down and ordered moves. The watcher can
  // only post one up, prepared at every possible interruption point.
  init(_ config: KeyWatch.Binding, releasing: Bool, availability: PrivateAvailability,
    approvals: [Approval], postAllowed: Bool,
    prepare: ([Step], PointerWindow, PrivateAcceptance) throws -> [() -> Bool]
  ) throws {
    guard let pair = config.pointer, let window = pair.window, config.valid, config.launched > 0,
      pair.acceptsAtomicHold(config.hold),
      let proof = approvals.first(where: {
        $0.button == pair.button && $0.dragging == (pair.drag != nil)
          && $0.flags == pair.flags && $0.clicks == pair.clicks
          && availability.allows(.axIdentity, $0.accepted)
          && availability.delivery($0.accepted, window: true, postAllowed: postAllowed) == .skyLight
      })?.accepted else { throw Refusal.unavailable }

    var steps = [Step(type: releasing ? pair.button.up : pair.button.down, point: pair.start)]
    if let path = PointerDragPath(from: pair.start, to: pair.end, drag: pair.drag) {
      for index in 1...path.steps {
        let point = path.point(index)
        guard window.contains(point), point != steps.last?.point else { throw Refusal.stale }
        steps.append(Step(type: releasing ? pair.button.up : pair.button.drag, point: point))
      }
    }
    let handles = try prepare(steps, window, proof)
    guard handles.count == steps.count else { throw Refusal.unavailable }
    events = Array(zip(steps, handles))
    self.releasing = releasing
  }

  // Each side is owned by one serial worker. A failed attempt consumes
  // the route even if the underlying transport reported no delivery.
  func post(_ type: CGEventType, at point: CGPoint) -> Bool {
    guard !stopped else { return false }
    stopped = true
    let expected = Step(type: type, point: point)
    let index = releasing ? events.firstIndex { $0.0 == expected } : next
    guard let index, events.indices.contains(index), events[index].0 == expected,
      events[index].1() else { return false }
    next += 1
    stopped = releasing || next == events.count
    return true
  }
}
