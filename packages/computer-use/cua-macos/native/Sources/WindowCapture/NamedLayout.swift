import AppKit

extension WindowLayout {
  // Only a resolved entry from the live catalog can select a layout route.
  static func named(_ binding: AXActionCatalog.Entry, argument: Any?) throws -> Self? {
    switch binding.route {
    case .known where binding.name == "AXZoomWindow":
      guard argument == nil else { throw Refusal.invalidRequest }
      return .zoom
    case .attribute(kAXWindowRole, kAXPositionAttribute): return .move
    case .attribute(kAXWindowRole, kAXSizeAttribute): return .resize
    case .attribute(kAXWindowRole, kAXMinimizedAttribute):
      guard let bit = argument as? NSNumber, CFGetTypeID(bit) == CFBooleanGetTypeID()
      else { throw Refusal.invalidRequest }
      return bit.boolValue ? .minimize : .restore
    default: return nil
    }
  }
}

// Ephemeral link between the reviewed element and the existing window command.
// The original element and live membership are checked again inside its fence.
struct NamedLayout {
  let layout: WindowLayout
  let target: String
  let identity: WindowIdentity
  let activity: Int
  let argument: WindowLayout.Argument?
  let verify: () throws -> Void

  init(_ layout: WindowLayout, input: InputDispatch, element: ElementState,
    verify: @escaping () throws -> Void) throws {
    let obs = input.observation
    let control = element.control
    guard input.call.kind == .performAction, obs.permitsElement(element),
      obs.window.layout, control.window.binding == obs.window.window.binding else { throw Refusal.forbidden }
    self.layout = layout
    target = obs.target
    identity = obs.window
    activity = input.activity
    self.verify = verify
    if layout == .zoom {
      guard control.node == control.window.ax || control.node.same(kAXWindowAttribute, control.window.ax)
      else { throw Refusal.stale }
      argument = .zoom(control.node)
    } else {
      guard control.role == kAXWindowRole, control.node == control.window.ax else { throw Refusal.stale }
      switch layout {
      case .move, .resize:
        argument = try layout.argument(input.call.params.object("argument"), scoped: false)
      case .minimize, .restore: argument = nil
      default: throw Refusal.forbidden
      }
    }
  }
}
