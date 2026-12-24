import CoreGraphics
import Foundation

// The input worker owns ordering and the receiver checks. An attempt consumes
// this copy even if permission was revoked. Success is not a delivery receipt.
package final class PreparedPIDEvent {
  package let delivery: PrivateAvailability.Delivery
  private let lock = NSLock()
  private var send: (() -> Bool)?

  fileprivate init(_ delivery: PrivateAvailability.Delivery, send: @escaping () -> Bool) {
    self.delivery = delivery
    self.send = send
  }

  package func post(postAllowed: Bool) -> Bool {
    let attempt = lock.withLock {
      defer { send = nil }
      return send
    }
    return postAllowed && attempt?() == true
  }
}

protocol PIDEventRecord: AnyObject {
  var type: CGEventType { get }
  var location: CGPoint { get }
  var timestamp: CGEventTimestamp { get set }
  func getIntegerValueField(_ field: CGEventField) -> Int64
  func setIntegerValueField(_ field: CGEventField, value: Int64)
}

extension CGEvent: PIDEventRecord {}

package struct WindowPointerEvent {
  let input: PIDEventRouter<CGEvent>.Input

  package init(_ event: CGEvent, group: Int64? = nil, number: Int64? = nil, drag: Bool = false) {
    input = .init(event, group: group, number: number, drag: drag)
  }
}

// Keep the same preparation and dispatch code for CGEvent and offline records.
// Resolve only the selected functions, after checking independent receipts.
struct PIDEventRouter<Event: PIDEventRecord> {
  typealias Post = (pid_t, Event) -> Void
  typealias SetPoint = (Event, CGFloat, CGFloat) -> Void
  typealias SetField = (Event, UInt32, Int64) -> Void
  let availability: PrivateAvailability
  var duplicate: (Event) -> Event?
  var privatePost: () -> Post?
  let publicPost: Post
  var localPoint: () -> SetPoint?
  var integerField: () -> SetField?
  let permitted: () -> Bool
  let uptime: () -> UInt64

  struct Input {
    let event: Event
    let group, number: Int64?
    let drag: Bool

    init(_ event: Event, group: Int64? = nil, number: Int64? = nil, drag: Bool = false) {
      self.event = event
      self.group = group
      self.number = number
      self.drag = drag
    }

    // DSH WindowPointerInput uses subtype 3 for a click or move, 0 for
    // every leg of a drag. A wheel only carries the common window fields.
    func mouseFields(_ copy: Event) -> [(UInt32, Int64)]? {
      let button: Int64
      switch copy.type {
      case .scrollWheel: return !drag && group == nil && number == nil ? [] : nil
      case .mouseMoved, .leftMouseDown, .leftMouseUp, .leftMouseDragged: button = 0
      case .rightMouseDown, .rightMouseUp, .rightMouseDragged: button = 1
      case .otherMouseDown, .otherMouseUp, .otherMouseDragged: button = 2
      default: return nil
      }
      let dragging = drag || [.leftMouseDragged, .rightMouseDragged, .otherMouseDragged].contains(copy.type)
      let clicks: Int64
      if copy.type == .mouseMoved {
        guard !dragging else { return nil }
        clicks = 0
      } else {
        clicks = copy.getIntegerValueField(.mouseEventClickState)
        guard copy.getIntegerValueField(.mouseEventButtonNumber) == button,
          clicks == 1 || (clicks == 2 && button == 0 && !dragging) else { return nil }
      }
      var fields: [(UInt32, Int64)] = [(1, clicks), (3, button), (7, dragging ? 0 : 3)]
      if let group { fields.append((58, group)) }
      if let number { fields.append((0, number)) }
      return fields
    }
  }

  private func stampWindow(
    _ events: [Event], inputs: [Input], pid: pid_t, id: CGWindowID, bounds: CGRect
  ) -> Bool {
    guard id != kCGNullWindowID, !bounds.isInfinite, !bounds.isNull,
      bounds.size.width > 0, bounds.size.height > 0,
      bounds.maxX.isFinite, bounds.maxY.isFinite,
      let point = localPoint(), let set = integerField() else { return false }

    // Validate the last event before changing even the first private copy.
    var stamps = [(CGPoint, [(UInt32, Int64)])]()
    for (event, input) in zip(events, inputs) {
      // Check both frames. Rounding in the subtraction can otherwise turn
      // the excluded far edge into an interior local point.
      let screen = event.location
      guard screen.x >= bounds.minX, screen.x < bounds.maxX,
        screen.y >= bounds.minY, screen.y < bounds.maxY else { return false }
      let local = CGPoint(x: screen.x - bounds.origin.x, y: screen.y - bounds.origin.y)
      guard local.x >= 0, local.x < bounds.width, local.y >= 0, local.y < bounds.height,
        let fields = input.mouseFields(event) else { return false }
      stamps.append((local, fields))
    }
    for (event, stamp) in zip(events, stamps) {
      let (local, fields) = stamp
      point(event, local.x, local.y)
      set(event, 40, Int64(pid))
      for field: UInt32 in [51, 91, 92] { set(event, field, Int64(id)) }
      for (field, value) in fields { set(event, field, value) }
    }
    return true
  }

  func prepare(
    _ inputs: [Input], pid: pid_t, window: (id: CGWindowID, bounds: CGRect)? = nil,
    accepted: PrivateAcceptance?, postAllowed: Bool, isolatedOwnedSample: Bool = false
  ) -> [PreparedPIDEvent]? {
    guard pid > 1, !inputs.isEmpty,
      let delivery = availability.delivery(accepted, window: window != nil,
        postAllowed: postAllowed, isolatedOwnedSample: isolatedOwnedSample), permitted()
    else { return nil }
    let post: Post
    switch delivery {
    case .skyLight:
      guard let resolved = privatePost() else { return nil }
      post = resolved
    case .coreGraphics: post = publicPost
    }

    var events = [Event]()
    for input in inputs {
      guard let event = duplicate(input.event), event !== input.event else { return nil }
      events.append(event)
    }
    if let window {
      guard stampWindow(events, inputs: inputs, pid: pid, id: window.id, bounds: window.bounds)
      else { return nil }
    } else {
      guard events.allSatisfy({ [.flagsChanged, .keyDown, .keyUp].contains($0.type) }) else { return nil }
    }
    return events.map { event in
      PreparedPIDEvent(delivery) { [permitted, uptime] in
        guard permitted() else { return false }
        event.timestamp = uptime()
        event.setIntegerValueField(.eventTargetUnixProcessID, value: Int64(pid))
        post(pid, event)
        return true
      }
    }
  }
}
