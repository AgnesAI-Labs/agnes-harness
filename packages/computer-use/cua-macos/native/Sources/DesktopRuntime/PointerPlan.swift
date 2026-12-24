import AppKit

// Bind point space to the physical display and mode at observation time.
// Screen coordinates of a rotated display cannot be inferred from a frame.
struct PointerDisplay: Equatable {
  let id: CGDirectDisplayID
  let bounds: CGRect
  let width, height: Int

  init?(_ rect: CGRect) {
    var ids = [CGDirectDisplayID](repeating: 0, count: 2)
    var count: UInt32 = 0
    guard rect.isFiniteRect, !rect.isEmpty,
      CGGetDisplaysWithRect(rect, 2, &ids, &count) == .success, count == 1,
      CGDisplayRotation(ids[0]) == 0, CGDisplayIsInMirrorSet(ids[0]) == 0,
      let mode = CGDisplayCopyDisplayMode(ids[0]), CGDisplayBounds(ids[0]).contains(rect)
    else { return nil }
    id = ids[0]
    bounds = CGDisplayBounds(id)
    width = mode.pixelWidth
    height = mode.pixelHeight
  }
}

// A PID tap cannot identify the receiving window. Keep process events
// exclusive to one window. With two documents bind the peer as well and
// permit only an independently addressed AX action on the selected node.
enum PointerReceiver<Node: Equatable>: Equatable {
  case single
  case paired(Node, CGWindowID, CGRect)

  var usesAX: Bool { self != .single }

  static func resolve(
    target: Node, focused: Node?, id: CGWindowID, pid: pid_t, bounds: CGRect,
    peers: [Node], layers: [WindowLayer], document: (Node) throws -> CGRect
  ) throws -> Self {
    let visible = layers.filter { $0.pid == pid && $0.alpha > 0 }
    guard focused == target, id != kCGNullWindowID,
      WindowLayer.visibility(layers, pid: pid, bounds: bounds, id: id) == .visible,
      visible.count == peers.count
    else { throw Refusal.ambiguous }
    if peers == [target] { return .single }
    guard peers.count == 2, peers.contains(target), let other = peers.first(where: { $0 != target }),
      let sibling = visible.first(where: { $0.id != id }), sibling.id != kCGNullWindowID,
      sibling.layer == 0, sibling.alpha == 1, sibling.bounds.isFiniteRect, !sibling.bounds.isEmpty,
      !sibling.bounds.intersects(bounds),
      try document(target) == bounds, try document(other) == sibling.bounds
    else { throw Refusal.ambiguous }
    return .paired(other, sibling.id, sibling.bounds)
  }
}

extension WindowIdentity {
  func pointerWindow() throws -> PointerReceiver<AXUIElement> {
    try check()
    let app = try window.owner.validate()
    let root = AXUIElementCreateApplication(window.owner.pid)
    guard let id = screenID, id != kCGNullWindowID, app.isActive,
      let pointerDisplay, pointerDisplay == PointerDisplay(rect),
      NSWorkspace.shared.frontmostApplication == app,
      let peers = try root.checkedRead(kAXWindowsAttribute) as? [AXUIElement]
    else { throw Refusal.ambiguous }
    return try .resolve(
      target: window.ax, focused: root.element(kAXFocusedWindowAttribute), id: id,
      pid: window.owner.pid, bounds: rect, peers: peers, layers: WindowLayer.current()
    ) { node in
      guard node.belongs(to: window.owner.pid),
        node.read(kAXRoleAttribute) as? String == kAXWindowRole,
        try node.subrole() == kAXStandardWindowSubrole,
        node.read(kAXModalAttribute) as? Bool == false,
        node.read(kAXMinimizedAttribute) as? Bool == false, let bounds = node.bounds
      else { throw Refusal.ambiguous }
      return bounds
    }
  }

  func hit(_ point: CGPoint) throws -> AXUIElement {
    guard rect.contains(point), let id = screenID else { throw Refusal.stale }
    let top = { VisualCoordinator.topWindow(at: point) }
    let number = Thread.isMainThread ? top() : DispatchQueue.main.sync(execute: top)
    var hit: AXUIElement?
    guard number == Int(id),
      AXUIElementCopyElementAtPosition(
        AXUIElementCreateSystemWide(), Float(point.x), Float(point.y), &hit) == .success,
      let hit, hit.belongs(to: window.owner.pid), hit.same(kAXWindowAttribute, window.ax),
      try hit.subrole() != kAXSecureTextFieldSubrole
    else { throw Refusal.stale }
    return hit
  }
}

struct PointerPlan {
  struct Anchor {
    let point: CGPoint
    let element: ElementState
    let path: AXPath
    let centered: Bool
    func check(_ observation: Observation, unchanged: Bool, flags: CGEventFlags = []) throws {
      let control = element.control
      if !observation.elements.isEmpty {
        guard observation.complete || observation.permitsElement(element) else { throw Refusal.stale }
        if element.folder != nil && !unchanged {
          try observation.checkFolderSelection(element, flags: flags)
        } else {
          try observation.checkTreePath(element)
          if let folder = element.folder {
            guard observation.folderCollection(element) != nil,
              FolderPointer(control, label: element.rawLabel) == folder
            else { throw Refusal.stale }
          }
        }
      }
      guard try observation.window.hit(point) == control.node, try AXPath(control) == path,
        control.node.bounds == element.frame,
        control.node.read(kAXRoleAttribute) as? String == control.role
      else { throw Refusal.stale }
      if centered {
        guard let frame = element.frame,
          try PointerPlan.center(frame, in: observation.window.rect, clips: path.ancestors.map(\.bounds)) == point
        else { throw Refusal.stale }
      }
      if unchanged || element.folder != nil || element.text != nil {
        try element.validate(editing: unchanged && element.text != nil,
          selecting: !unchanged && element.text != nil)
      }
    }
  }

  let input: PointerRequest
  let receiver: PointerReceiver<AXUIElement>
  let pressWindow: PointerWindow?
  let start: Anchor
  let end: Anchor?
  let bars: [(ScrollBar, Int)]
  let scrollArea: ElementState?
  let observation: Observation

  // A background point must belong to a single, unclipped branch of this
  // window's AX tree. Never ask the system-wide hit test about an overlay.
  static func hoverHit<Node: Hashable>(
    _ point: CGPoint, root: Node, rows: [(Node, Node?, CGRect?)]
  ) throws -> Node {
    var hits = Set<Node>()
    var parents = Set<Node>()
    for (node, parent, frame) in rows {
      guard let frame, frame.isFiniteRect else { throw Refusal.stale }
      guard frame.contains(point) else { continue }
      if let parent {
        guard node != root, hits.contains(parent) else { throw Refusal.stale }
        parents.insert(parent)
      } else if node != root { throw Refusal.stale }
      guard hits.insert(node).inserted else { throw Refusal.ambiguous }
    }
    let leaves = hits.subtracting(parents)
    guard hits.contains(root), leaves.count == 1, let leaf = leaves.first
    else { throw Refusal.ambiguous }
    return leaf
  }

  static func plainClick(_ r: PointerRequest) -> Bool {
    guard case .element = r.start, case .click(let press) = r.operation else { return false }
    return press.button == .left && press.count == 1 && !press.extended && press.flags.isEmpty
  }

  // Require a supported postcondition before arming a physical click. A
  // successful PID tap cannot establish a context menu or a second toggle.
  static func canVerifyClick(_ press: PointerRequest.Press, role: String, directed: Bool = false) -> Bool {
    // Only a bound slider offers an independent numeric readback for
    // secondary buttons. Never infer a menu, selection or activation.
    guard press.button == .left else { return directed && role == kAXSliderRole }
    switch role {
    case kAXCheckBoxRole, kAXRadioButtonRole: return press.count == 1
    case kAXTextFieldRole, kAXTextAreaRole, kAXSliderRole, kAXRowRole, kAXGroupRole, kAXImageRole:
      return true
    default: return false
    }
  }

  static func pressable(_ el: ElementState) -> Bool {
    el.control.role == kAXCheckBoxRole && el.catalog.command?.mechanism == kAXPressAction
      && el.pressed && allowed(el)
  }

  static func center(_ frame: CGRect, in window: CGRect, clips: [CGRect?] = [],
    mask: (FrameGeometry, CGRect)? = nil
  ) throws -> CGPoint {
    guard window.isFiniteRect, frame.isFiniteRect, !frame.isEmpty, window.contains(frame),
      clips.allSatisfy({ clip in
        guard let clip, clip.isFiniteRect else { return false }
        return clip.contains(frame)
      }) else { throw Refusal.stale }
    let point = CGPoint(x: frame.midX, y: frame.midY)
    if let (geometry, box) = mask {
      guard geometry.bounds == window, geometry.width > 0, geometry.height > 0,
        box.contains(CGPoint(
          x: (point.x - window.minX) * CGFloat(geometry.width) / window.width,
          y: (point.y - window.minY) * CGFloat(geometry.height) / window.height))
      else { throw Refusal.forbidden }
    }
    return point
  }

  // A masked image can veto the full element center, never relocate it.
  static func elementPoint(_ item: ElementState, in obs: Observation) throws -> CGPoint {
    guard let frame = item.frame else { throw Refusal.stale }
    guard let visual = obs.visual else { return try center(frame, in: obs.window.rect) }
    guard let inspection = visual.inspection,
      let index = inspection.regions.firstIndex(where: {
        inspection.controls[$0.index].node == item.control.node
      }), visual.regions.indices.contains(index)
    else { throw Refusal.stale }
    let box = visual.regions[index]
    try visual.geometry.validateRegions(visual.regions)
    guard try visual.geometry.pixels(inspection.regions[index].rect, inset: 2) == box
    else { throw Refusal.stale }
    return try center(frame, in: obs.window.rect, mask: (visual.geometry, box))
  }

  static func allowed(_ el: ElementState, scrolling: Bool = false) -> Bool {
    guard el.enabled, let frame = el.frame, frame.isFiniteRect, !frame.isEmpty,
      !PixelControl.sensitive(el.rawLabel ?? ""), !PixelControl.sensitive(el.value ?? "")
    else { return false }
    // Never turn an unclassified command, link, menu, submission or
    // window decoration into an ordinary coordinate write.
    switch el.control.role {
    case kAXRowRole, kAXGroupRole, kAXImageRole: return el.folder != nil
    case kAXScrollAreaRole: return scrolling && !el.scrollBars.isEmpty
    case kAXSliderRole: return el.catalog.setting != nil
    case kAXCheckBoxRole, kAXRadioButtonRole: return el.catalog.command != nil
    case kAXTextFieldRole, kAXTextAreaRole: return el.text != nil
    default: return false
    }
  }

  // A wheel targets the innermost scroll area at the actual hit. A nested
  // scroller must never consume an event addressed to its parent.
  static func scrollReceiver<Node>(
    path: [Node], role: (Node) throws -> String?
  ) throws -> Node {
    for node in path {
      guard let name = try role(node) else { throw Refusal.stale }
      if name == kAXScrollAreaRole { return node }
    }
    throw Refusal.forbidden
  }

  init(_ r: PointerRequest, _ obs: Observation) throws {
    guard obs.expires > .now, r.windowId == nil || r.windowId == obs.target,
      r.snapshotId == nil || r.snapshotId == obs.id else { throw Refusal.stale }
    let identity = obs.window
    receiver = try identity.pointerWindow()
    if receiver.usesAX {
      guard Self.plainClick(r), obs.focusedDocument else { throw Refusal.forbidden }
    }
    try obs.context.check(identity.window)
    guard obs.context.window == identity.window.ax, !PixelControl.sensitive(identity.title),
      !obs.restrictedWrite || (obs.elements.isEmpty && obs.visual?.inspection != nil)
        || (!obs.requiresCreatedEditor && obs.visual == nil && Self.plainClick(r))
    else { throw Refusal.forbidden }
    let visual = obs.visual
    if let visual {
      guard identity.screenID == visual.window, visual.geometry.bounds == identity.rect
      else { throw Refusal.stale }
    }
    if r.pixel || obs.elements.isEmpty {
      guard let visual,
        let inspection = visual.inspection, inspection.regions.count == visual.regions.count
      else { throw Refusal.stale }
      try inspection.verify(PixelInspection(identity, check: {}))
    }
    let candidates = obs.elements.isEmpty
      ? try SnapshotRows(visual?.inspection?.controls ?? [], limit: PixelControl.nodeLimit, project: ElementState.init)
      : obs.elements
    let geometry = visual?.geometry ?? FrameGeometry(bounds: identity.rect, width: 0, height: 0)
    let wheel: Bool
    if case .scroll = r.operation { wheel = true } else { wheel = false }
    func resolve(_ endpoint: PointerRequest.Endpoint) throws -> Anchor {
      let point: CGPoint
      let el: ElementState
      switch endpoint {
      case .element(let id):
        try obs.requireDelivered(id)
        guard let item = obs.elements.first(where: { $0.id == id })
        else { throw Refusal.stale }
        guard obs.complete || obs.permitsElement(item) else { throw Refusal.stale }
        point = try Self.elementPoint(item, in: obs)
        el = item
      case .point(let x, let y):
        point = try geometry.pointer(x, y, pixel: r.pixel, revealed: visual?.regions ?? [])
        let hit = try identity.hit(point)
        guard let item = candidates.first(where: { $0.control.node == hit }) else {
          throw Refusal.stale
        }
        el = item
        if let visual {
          guard let inspection = visual.inspection,
            let index = inspection.regions.firstIndex(where: {
              inspection.controls[$0.index].node == hit
            }),
            visual.regions.indices.contains(index),
            try geometry.pixels(inspection.regions[index].rect, inset: 2) == visual.regions[index],
            visual.regions[index].contains(
              CGPoint(
                x: (point.x - identity.rect.minX) * CGFloat(geometry.width) / identity.rect.width,
                y: (point.y - identity.rect.minY) * CGFloat(geometry.height) / identity.rect.height)
            )
          else { throw Refusal.forbidden }
        }
      }
      guard Self.allowed(el, scrolling: wheel), el.frame?.contains(point) == true,
        el.id != obs.submission?.element.id
      else { throw Refusal.forbidden }
      if el.folder != nil {
        guard FolderPointer.permits(r),
          let collection = obs.folderCollection(el),
          r.press?.flags != .maskShift || collection.selection?.count == 1
        else { throw Refusal.forbidden }
      }
      let anchor = Anchor(point: point, element: el, path: try AXPath(el.control), centered: r.space == nil)
      try anchor.check(obs, unchanged: true)
      return anchor
    }
    let source = try resolve(r.start)
    if receiver.usesAX && !Self.pressable(source.element) { throw Refusal.forbidden }
    if r.press != nil, !receiver.usesAX, identity.window.routesTrackingByWindow {
      let number = try identity.window.binding.trackingNumber(identity.screenID)
      guard identity.catalogID == number, identity.window.numberIsCurrent,
        !identity.window.readOnly else { throw Refusal.stale }
      pressWindow = PointerWindow(number: number, bounds: identity.rect)
    } else { pressWindow = nil }
    if let press = r.press, press.button != .left {
      guard pressWindow != nil, source.element.control.role == kAXSliderRole,
        let value = source.element.value.flatMap(Double.init), value.isFinite else { throw Refusal.unavailable }
    }
    if case .click(let press) = r.operation,
      !Self.canVerifyClick(press, role: source.element.control.role, directed: pressWindow != nil)
    { throw Refusal.unavailable }
    let destination: Anchor?
    if case .drag(_, let to) = r.operation {
      let last = try resolve(to)
      // Only these controls have a drag postcondition. A different
      // receiver would need its own independently reviewed drop effect.
      guard source.element.control.node == last.element.control.node,
        [kAXSliderRole, kAXTextFieldRole, kAXTextAreaRole].contains(source.element.control.role),
        floor(source.point.x) != floor(last.point.x) || floor(source.point.y) != floor(last.point.y)
      else { throw Refusal.forbidden }
      destination = last
    } else { destination = nil }
    var expected = [(ScrollBar, Int)]()
    var scrolling: ElementState?
    if case .scroll(let dx, let dy) = r.operation {
      let area = try Self.scrollReceiver(
        path: [source.element.control.node] + source.path.ancestors
      ) { try $0.checkedRead(kAXRoleAttribute) as? String }
      guard let element = candidates.first(where: { $0.control.node == area }),
        element.frame?.contains(source.point) == true
      else { throw Refusal.forbidden }
      try element.validate()
      scrolling = element
      for (key, lines) in [
        (kAXVerticalScrollBarAttribute, dy), (kAXHorizontalScrollBarAttribute, dx),
      ] where lines != 0 {
        guard let bar = element.scrollBars[key], !expected.contains(where: { $0.0.node == bar.node }),
          lines > 0 ? bar.position > 0 : bar.position < 1
        else { throw Refusal.forbidden }
        expected.append((bar, lines))
      }
    }
    bars = expected
    scrollArea = scrolling
    self.input = r
    start = source
    end = destination
    observation = obs
  }

  // The first click can change selection. Keep the original target and
  // value checks when validating the second hit.
  func checkBeforeSend(first: Bool) throws {
    try check(unchanged: first)
    guard !first else { return }
    if start.element.folder == nil && start.element.text == nil { try start.element.validate() }
    if let inspection = observation.visual?.inspection {
      try inspection.verify(PixelInspection(observation.window, check: {}))
    }
  }

  func checkDragPoint(_ point: CGPoint, live: () -> Bool) throws {
    guard end != nil, live() else { throw Refusal.stale }
    try check(unchanged: false)
    let identity = observation.window
    if let visual = observation.visual {
      guard let inspection = visual.inspection, live() else { throw Refusal.stale }
      try inspection.verify(PixelInspection(identity, check: { try demand(live()) }))
    }
    guard live(), try identity.hit(point) == start.element.control.node,
      start.element.frame?.contains(point) == true, live()
    else { throw Refusal.stale }
  }

  func check(unchanged: Bool) throws {
    let identity = observation.window
    if let pressWindow {
      guard identity.window.numberIsCurrent, identity.window.binding.number == pressWindow.number,
        identity.rect == pressWindow.bounds else { throw Refusal.stale }
    }
    guard try identity.pointerWindow() == receiver, !receiver.usesAX || observation.focusedDocument
    else { throw Refusal.stale }
    try observation.context.check(identity.window)
    try start.check(observation, unchanged: unchanged, flags: input.press?.flags ?? [])
    try end?.check(observation, unchanged: unchanged)
    if unchanged {
      try scrollArea?.validate()
      if let inspection = observation.visual?.inspection {
        try inspection.verify(PixelInspection(identity, check: {}))
      }
      for (bar, _) in bars { try demand(bar.node.scrollPosition == bar.position) }
    }
    guard observation.expires > .now else { throw Refusal.stale }
  }

  // Hover promises only delivery at the verified hit, never a tooltip.
  // Mutating operations also require independent effect evidence.
  func verified(delivered: Bool) throws -> Bool {
    guard delivered else { return false }
    if case .move = input.operation {
      try check(unchanged: true)
      return true
    }
    if let folder = start.element.folder, input.press?.count == 2 {
      // Navigation replaces both the title and the old item. Require proof
      // from the original AX window and its original visible CG layer.
      let identity = observation.window
      try identity.window.validate()
      guard let id = identity.screenID, observation.expires > .now,
        let document = identity.window.ax.read(kAXDocumentAttribute) as? String,
        Data(document.utf8) == folder.destination else { return false }
      try WindowLayer.requireVisible(id: id, pid: identity.window.owner.pid, bounds: identity.rect)
      return true
    }
    try check(unchanged: false)
    if case .scroll = input.operation {
      guard !bars.isEmpty, let scrollArea else { return false }
      let current = ScrollBar.read(scrollArea.control)
      return bars.allSatisfy { bar, lines in
        guard let now = current.values.first(where: { $0.node == bar.node })?.position else {
          return false
        }
        return lines > 0 ? now < bar.position : now > bar.position
      }
    }
    guard let press = input.press else { return false }
    let old = start.element
    guard press.button == .left || (pressWindow != nil && old.control.role == kAXSliderRole)
    else { return false }
    if old.folder != nil {
      // check(unchanged: false) already proved the exact new selection.
      guard let before = observation.folderCollection(old)?.selection else { return false }
      return press.flags == .maskCommand || before != [old.control.node]
    }
    let now = ElementState(old.control)
    guard now.enabled, now.rawLabel == old.rawLabel else { return false }
    switch old.control.role {
    case kAXCheckBoxRole, kAXRadioButtonRole:
      return press.count == 1 && end == nil && now.value == (old.value == "0" ? "1" : "0")
    case kAXSliderRole:
      guard let before = old.value.flatMap(Double.init), let after = now.value.flatMap(Double.init),
        before.isFinite, after.isFinite
      else { return false }
      return before != after
    default:
      guard let text = old.text, let latest = now.text, latest.document == text.document,
        now.value == old.value, let range = latest.selection, let before = text.selection
      else { return false }
      return range != before && (end == nil && press.count == 1 || range.length > 0)
    }
  }
}

extension Observation {
  var focusedDocument: Bool {
    guard complete, !restrictedWrite, let snapshot = windowBaseline,
      snapshot.id == id, snapshot.expires > .now, let row = snapshot.rows[target],
      row.focus == .init(active: true, receiver: true), row.state.visibility == "visible",
      row.identity.screenID == window.screenID, row.identity.window.ax == window.window.ax,
      context.window == window.window.ax, let focus = context.focus,
      let field = elements.first(where: { $0.control.node == focus }),
      (try? checkTreePath(field)) != nil
    else { return false }
    return true
  }
}
