import AppKit

struct AXHoverUnavailable: Error {
  let code = "UNSUPPORTED"
  let detail = "HOVER_UNAVAILABLE"
}

struct AXHoverScope: Equatable {
  let lease, target, snapshot: String
  let revision: [String: Int]
  let activity: Int

  func admit(_ request: PointerRequest, grant: Int, epoch: Int, authorized: Bool, held: Bool) throws {
    guard authorized, !held, case .move = request.operation else { throw Refusal.forbidden }
    guard revision["grantRevision"] == grant, revision["controlEpoch"] == epoch,
      request.windowId == nil || request.windowId == target,
      request.snapshotId == nil || request.snapshotId == snapshot
    else { throw Refusal.stale }
  }
}

struct AXHoverInfo {
  let role: String
  let enabled: Bool
  let actions: [String]

  static let alternate = "AXShowAlternateUI"
  static let restore = "AXShowDefaultUI"
  var reversible: Bool {
    enabled && actions.contains(Self.alternate) && actions.contains(Self.restore)
  }
}

// One desktop worker owns the revealed node. It is never a button-down anchor.
final class AXHover<Node: Hashable> {
  private var revealed: (scope: AXHoverScope, node: Node)?

  func clear(_ target: String) {
    if revealed?.scope.target == target { revealed = nil }
  }

  private func resolve(
    _ path: [Node], keeping old: Node?, inspect: (Node) throws -> AXHoverInfo
  ) throws -> Node? {
    var visited = Set<Node>()
    var nearest: Node?
    for node in path {
      guard visited.insert(node).inserted else { throw Refusal.stale }
      let info = try inspect(node)
      guard info.role != kAXApplicationRole else { throw Refusal.stale }
      // A descendant may have its own pair. Closing its parent would
      // invalidate the very node the user wants to enter.
      if node == old || (nearest == nil && info.reversible) { nearest = node }
      if info.role == kAXSheetRole || info.role == kAXWindowRole { return nearest }
    }
    throw Refusal.stale
  }

  func move(
    in scope: AXHoverScope, path: () throws -> [Node], inspect: (Node) throws -> AXHoverInfo,
    validate: (Node) throws -> Void, check: () throws -> Void, perform: (Node, String) throws -> Bool
  ) throws -> Object {
    let old = revealed?.scope == scope ? revealed?.node : nil
    revealed = nil
    var attempted = false
    func send(_ node: Node, _ name: String) throws {
      try check()
      attempted = true
      guard try perform(node, name) else { throw Refusal.unconfirmed }
      try check()
    }
    do {
      try check()
      let branch = try path()
      let next = try resolve(branch, keeping: old, inspect: inspect)
      guard old != nil || next != nil else { throw AXHoverUnavailable() }
      if let old { try validate(old) }
      if let next, next != old { try validate(next) }
      // Both ends must still be eligible before the first AX write.
      guard try resolve(branch, keeping: old, inspect: inspect) == next else { throw Refusal.stale }
      if let old {
        let prior = try inspect(old)
        guard prior.enabled, prior.actions.contains(AXHoverInfo.restore) else { throw Refusal.stale }
        if old != next { try send(old, AXHoverInfo.restore) }
        else { try check() }
      }
      if let next, next != old {
        // Restoration can destroy or replace the planned recipient.
        if old != nil {
          guard try path() == branch else { throw Refusal.stale }
          try validate(next)
          guard try resolve(branch, keeping: nil, inspect: inspect) == next else { throw Refusal.stale }
        }
        try send(next, AXHoverInfo.alternate)
      }
      if let next { revealed = (scope, next) }
      return ["dispatched": attempted, "hoverRoute": "accessibility", "systemPointerMoved": false]
    } catch {
      if attempted { throw Refusal.unconfirmed }
      throw error
    }
  }
}

// Resolve from one admitted observation. Neither the foreground window nor
// the physical pointer identifies a background AX receiver.
struct AXHoverTarget {
  let request: PointerRequest
  let observation: Observation
  let budget: AXReadBudget
  private var identity: WindowIdentity { observation.window }

  func inspect(_ node: AXUIElement) throws -> AXHoverInfo {
    let role = try identity.window.reader.checkedRole(node, budget: budget)
    guard try node.checkedRead(kAXEnabledAttribute, budget: budget) as? Bool == true else {
      return AXHoverInfo(role: role, enabled: false, actions: [])
    }
    try budget.spend()
    var raw: CFArray?
    let status = AXUIElementCopyActionNames(node, &raw)
    let names = try AXActionCatalog.strings(status, raw)
    try budget.spend(0)
    return AXHoverInfo(role: role, enabled: true, actions: names)
  }

  private func element(_ node: AXUIElement) throws -> ElementState {
    guard let item = observation.elements.first(where: { $0.control.node == node }),
      !item.control.menu, item.id != observation.submission?.element.id,
      !PixelControl.sensitive(item.rawLabel ?? ""), !PixelControl.sensitive(item.value ?? ""),
      observation.complete || observation.permitsElement(item)
    else { throw Refusal.forbidden }
    try observation.requireDelivered(item.id)
    try observation.checkTreePath(item)
    try item.validate()
    return item
  }

  func validate(_ node: AXUIElement) throws {
    if let inspection = observation.visual?.inspection {
      guard let control = inspection.controls.first(where: { $0.node == node })
      else { throw Refusal.stale }
      if node != identity.window.ax { _ = try AXPath(control) }
    } else {
      guard try element(node).enabled else { throw Refusal.stale }
    }
  }

  func path() throws -> [AXUIElement] {
    try budget.spend(0)
    guard observation.expires > .now, !PixelControl.sensitive(identity.title),
      try identity.window.ax.checkedRead(kAXModalAttribute, budget: budget) as? Bool == false
    else { throw Refusal.stale }
    let control: Control
    switch request.start {
    case .element(let id):
      guard observation.visual == nil, let item = observation.elements.first(where: { $0.id == id })
      else { throw Refusal.stale }
      try identity.checkTree(budget: budget)
      control = try element(item.control.node).control
    case .point(let x, let y):
      if let frame = observation.visual {
        control = try pixel(x, y, frame)
      } else {
        guard !request.pixel, observation.complete else { throw Refusal.stale }
        let geometry = FrameGeometry(bounds: identity.rect, width: 0, height: 0)
        let point = try geometry.pointer(x, y, pixel: false, revealed: [])
        let root = identity.window.ax
        let hit = try PointerPlan.hoverHit(point, root: root, rows: observation.elements.compactMap {
          $0.control.menu ? nil : ($0.control.node, $0.control.identity?.parent, $0.frame)
        })
        // A sibling may have moved over the original hit without changing
        // the hit's own frame or position in the tree.
        let current = try identity.window.snapshotResult(
          depth: observation.depth, limit: observation.limit, readBudget: budget)
        guard current.complete, try PointerPlan.hoverHit(point, root: root, rows: current.controls.compactMap {
          guard !$0.menu else { return nil }
          try budget.spend(0)
          return ($0.node, $0.identity?.parent, $0.node.bounds)
        }) == hit else { throw Refusal.stale }
        control = try element(hit).control
      }
    }
    if control.node == identity.window.ax { return [control.node] }
    return try [control.node] + AXPath(control).ancestors
  }

  private func pixel(_ x: Int, _ y: Int, _ frame: FrameBinding) throws -> Control {
    let geometry = frame.geometry
    guard identity.screenCurrent, frame.window == identity.screenID, geometry.bounds == identity.rect,
      geometry.validSource, let inspection = frame.inspection, inspection.regions.count == frame.regions.count
    else { throw Refusal.stale }
    try geometry.validateRegions(frame.regions)
    let point = try geometry.pointer(x, y, pixel: request.pixel, revealed: frame.regions)
    let pixel = CGPoint(
      x: (point.x - identity.rect.minX) * CGFloat(geometry.width) / identity.rect.width,
      y: (point.y - identity.rect.minY) * CGFloat(geometry.height) / identity.rect.height)
    guard let index = frame.regions.firstIndex(where: { $0.contains(pixel) }),
      try geometry.pixels(inspection.regions[index].rect, inset: 2) == frame.regions[index]
    else { throw Refusal.forbidden }
    try inspection.verify(PixelInspection(identity, check: { try budget.spend(0) }))
    return inspection.controls[inspection.regions[index].index]
  }
}
