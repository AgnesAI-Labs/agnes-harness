import AppKit
import CryptoKit

extension AXUIElement {
  var bounds: CGRect? {
    guard let pos = read(kAXPositionAttribute), CFGetTypeID(pos) == AXValueGetTypeID(),
      let size = read(kAXSizeAttribute), CFGetTypeID(size) == AXValueGetTypeID()
    else { return nil }
    var frame = CGRect.zero
    guard AXValueGetValue(pos as! AXValue, .cgPoint, &frame.origin),
      AXValueGetValue(size as! AXValue, .cgSize, &frame.size), !frame.isEmpty
    else { return nil }
    return frame
  }
}

// Only a fresh enumeration can carry a window token across a gap in CG
// inventory. The original AX binding must independently attest the number.
struct WindowSample<Element: Equatable>: Equatable {
  let binding: AXWindowBinding<Element>
  let catalogID: CGWindowID?
  let rect: CGRect
  let title: String

  func continues(_ prior: Self) -> Bool {
    guard binding == prior.binding else { return false }
    guard let number = binding.number else { return catalogID == prior.catalogID }
    return number != kCGNullWindowID && (catalogID ?? number) == number
      && (prior.catalogID ?? number) == number
  }

  // A retained token never carries an old point, frame or page to a new sample.
  func matches(rect current: CGRect?, title currentTitle: @autoclosure () -> String?) -> Bool {
    rect == current && title == currentTitle()
  }
}

struct WindowIdentity {
  let window: WindowRef
  let rect: CGRect
  let title: String
  var layout = false
  var placement: WindowPlacement?
  var screenID: CGWindowID? { placement?.id }
  let catalogID: CGWindowID?
  var sample: WindowSample<AXUIElement> {
    .init(binding: window.binding, catalogID: catalogID, rect: rect, title: title)
  }
  // Negative evidence only. A prior CG number never authorizes a screen operation.
  var priorID: CGWindowID?
  let pointerDisplay: PointerDisplay?
  let knownStandard: Bool
  init(_ window: WindowRef, catalogID: CGWindowID? = nil, previous: [WindowIdentity] = []) throws {
    guard let rect = window.ax.bounds, let title = window.ax.read(kAXTitleAttribute) as? String
    else { throw Refusal.unavailable }
    self.rect = rect
    pointerDisplay = PointerDisplay(rect)
    self.title = title
    self.window = window
    self.catalogID = catalogID
    // The minimized-dialog exception still needs an exact prior sample.
    let current = WindowSample(binding: window.binding, catalogID: catalogID, rect: rect, title: title)
    let previousMatch = previous.first { $0.sample == current }
    knownStandard = previousMatch != nil
    priorID = previousMatch?.screenID ?? previousMatch?.priorID
  }

  func canRelist(as other: WindowIdentity) -> Bool {
    guard other.sample.continues(sample) else { return false }
    if let expected = screenID ?? priorID, let actual = other.screenID ?? other.catalogID {
      return expected == actual
    }
    return true
  }

  // Existing requests cannot acquire a new mapping through a relist.
  func sameWindow(as other: WindowIdentity) -> Bool {
    catalogID == other.catalogID && canRelist(as: other)
  }

  var attributesCurrent: Bool {
    sample.matches(rect: window.ax.bounds, title: window.ax.read(kAXTitleAttribute) as? String)
  }

  func check() throws {
    try window.validate()
    guard attributesCurrent else { throw Refusal.stale }
  }
}

// A screenshot-authorized pixel target. Metadata windows have no AX identity;
// identity-backed screenshots retain the same observation metadata for the
// window-directed pointer route.
struct PixelObservation {
  // Upper bound for the host's single-inference receipt. The host further
  // limits coordinate input to 30 seconds after inference completes.
  static let lifetime: Duration = .seconds(90)

  let target: String
  let window: CGWindowID
  let pid: pid_t
  let bounds: CGRect
  let geometry: FrameGeometry
  let regions: [CGRect]
  let snapshotId: String
  let expires: ContinuousClock.Instant
  let revision: [String: Int]
  var identity: WindowIdentity? = nil
}

struct ElementState {
  let id = ref()
  let control: Control
  let enabled: Bool
  let label: String
  let rawLabel: String?
  let value: String?
  var folder: FolderPointer?
  let pressed: Bool
  let scrollBars: [String: ScrollBar]
  let catalog: AXCatalog
  let frame: CGRect?
  let text: TextContext?
  var insertionPoint: Int? { text?.caret }
  init(_ control: Control) {
    self.control = control
    let node = control.node
    enabled = node.enabled(for: control.role)
    let title = node.read(kAXTitleAttribute) as? String
    rawLabel = title?.isEmpty == false ? title : node.read(kAXDescriptionAttribute) as? String
    label = short(rawLabel)
    if [kAXTextAreaRole, kAXTextFieldRole].contains(control.role) {
      // Never infer emptiness from a failed AX read, or publish a location
      // reference for an unknown subrole or protected field.
      let plain = (try? control.plainTextField(label: rawLabel ?? "")) == true
      value =
        plain
        ? (control.role == kAXTextAreaRole
          ? control.textAreaValue : node.read(kAXValueAttribute) as? String) : nil
      if enabled, let value, value.utf8.count <= 65536 {
        text = try? TextContext(control, value: value)
      } else {
        text = nil
      }
    } else {
      text = nil
      let raw = node.read(kAXValueAttribute)
      value = (raw as? String) ?? (raw as? NSNumber)?.stringValue
    }
    pressed = enabled && node.actions().contains(kAXPressAction)
    scrollBars = ScrollBar.read(control)
    catalog = AXCatalog(control, enabled: enabled, pressed: pressed, label: label)
    frame = node.bounds
  }
  func validate(editing: Bool = false, selecting: Bool = false) throws {
    guard control.node.belongs(to: control.window.owner.pid),
      try control.node.subrole() != kAXSecureTextFieldSubrole
    else { throw Refusal.stale }
    let latest = ElementState(control)
    if selecting {
      // Selection may evolve during a gesture. The backing document may not.
      guard let text, let current = latest.text, current.document == text.document,
        current.focus == text.focus, current.window == text.window else { throw Refusal.stale }
    }
    if editing {
      guard let text, control.node.same(kAXWindowAttribute, control.window.ax),
        rawLabel?.utf16.map({ $0 }) == latest.rawLabel?.utf16.map({ $0 })
      else { throw Refusal.stale }
      try text.check(latest.text)
    }
    guard control.node.read(kAXRoleAttribute) as? String == control.role,
      latest.rawLabel == rawLabel, latest.enabled == enabled, latest.frame == frame,
      latest.pressed == pressed, latest.catalog == catalog, latest.scrollBars == scrollBars,
      latest.value?.utf8.map({ $0 }) == value?.utf8.map({ $0 })
    else { throw Refusal.stale }
  }
}

struct Observation {
  let inputSource = try? KeyboardSource.current()
  var inputLayout: KeyboardLayout? { try? inputSource?.layout }
  var id = ref()
  let target: String
  let window: WindowIdentity
  let elements: SnapshotRows<ElementState>
  let depth: Int
  let limit: Int
  let revision: [String: Int]
  let expires: ContinuousClock.Instant
  let editor: CreatedEditor?
  let requiresCreatedEditor: Bool
  let context: AXContext
  let complete: Bool
  var submission: Submission?
  var sampleStamp: ActivityTracker.Stamp?
  var visual: FrameBinding?
  var windowBaseline: WindowSnapshot?
  var allowsPaste = false
  var pages: StatePages?
  // Decimal element id shown in the AX text -> opaque ElementState id. Other
  // actions can resolve displayed ids without weakening ElementState identity.
  var indexAliases: [String: String] = [:]

  func resolveElementId(_ id: String) -> String { indexAliases[id] ?? id }

  func element(for id: String) -> ElementState? {
    let target = resolveElementId(id)
    return elements.first { $0.id == target }
  }

  func elementIndex(for id: String) -> Int? {
    let target = resolveElementId(id)
    return elements.firstIndex { $0.id == target }
  }

  // Whole-document, focus traversal, submission and raw input still require
  // complete coverage. Only explicitly addressed controls use the narrower test.
  var restrictedWrite: Bool { requiresCreatedEditor || !complete }

  func permitsElement(_ element: ElementState) -> Bool {
    guard !requiresCreatedEditor, visual == nil, element.enabled,
      !PixelControl.sensitive(element.label), element.id != submission?.element.id else { return false }
    let control = element.control
    guard window.window.readScope?.readOnly == false, !control.menu,
      let identity = control.identity, identity.hasPathEvidence, identity.node == control.node,
      identity.role == control.role, control.window.binding == window.window.binding
    else { return false }
    if complete { return true }
    return identity.independentTarget(control.position, root: window.window.ax, depth: control.depth)
  }

  func requireDelivered(_ id: String) throws {
    guard let index = elementIndex(for: id),
      pages?.delivered(index) != false else { throw Refusal.stale }
  }
}

struct ScrollRequest {
  let x, y: Int
  let horizontal: Bool
  let lines: Int

  init(_ request: Object) throws {
    let input = try PointerRequest(method: "scroll", params: request)
    guard input.space == .relative, case .point(let x, let y) = input.start,
      case .scroll(let dx, let dy) = input.operation, (dx == 0) != (dy == 0)
    else { throw Refusal.forbidden }
    self.x = x
    self.y = y
    horizontal = dx != 0
    lines = horizontal ? dx : dy
  }

  func point(in rect: CGRect) -> CGPoint {
    CGPoint(
      x: rect.minX + rect.width * CGFloat(x) / 1000,
      y: rect.minY + rect.height * CGFloat(y) / 1000)
  }

  func destination(from start: Double, increment: Double) throws -> Double {
    try demand((0...1).contains(start) && increment > 0 && increment <= 1)
    let end = min(1, max(0, start - Double(lines) * increment))
    try demand(end != start)
    return end
  }
}

struct ScrollBar: Equatable {
  let node: AXUIElement
  let position, step: Double

  static func read(_ control: Control) -> [String: Self] {
    guard control.role == kAXScrollAreaRole else { return [:] }
    let window = control.window
    var bars = [String: Self]()
    for key in [kAXHorizontalScrollBarAttribute, kAXVerticalScrollBarAttribute] {
      guard let bar = control.node.element(key), bar.belongs(to: window.owner.pid),
        bar.same(kAXWindowAttribute, window.ax),
        bar.read(kAXRoleAttribute) as? String == kAXScrollBarRole,
        bar.writable(kAXValueAttribute), let position = bar.scrollPosition
      else { continue }
      do {
        // Native scrollers can expose normalized progress without a unit.
        let raw = try bar.checkedRead(kAXValueIncrementAttribute)
        guard let step = raw == nil ? 0.01 : AXSetting.number(raw), step > 0, step <= 1 else {
          continue
        }
        bars[key] = Self(node: bar, position: position, step: step)
      } catch { continue }
    }
    return bars
  }
}

struct ScrollTarget {
  let area: AXUIElement
  let bar: AXUIElement
  let start, end: Double

  init(_ request: ScrollRequest, element: ElementState) throws {
    area = element.control.node
    let attribute =
      request.horizontal ? kAXHorizontalScrollBarAttribute : kAXVerticalScrollBarAttribute
    guard let observed = element.scrollBars[attribute] else { throw Refusal.forbidden }
    bar = observed.node
    start = observed.position
    end = try request.destination(from: start, increment: observed.step)
  }

  func check(_ current: ScrollTarget) throws {
    guard CFEqual(area, current.area), CFEqual(bar, current.bar),
      start == current.start, end == current.end
    else { throw Refusal.stale }
  }

  func send(beforeSend: () throws -> Void) throws -> Bool {
    try bar.write(kAXValueAttribute, NSNumber(value: end), beforeSend: beforeSend)
    guard let actual = bar.scrollPosition,
      [kAXHorizontalScrollBarAttribute, kAXVerticalScrollBarAttribute].contains(where: {
        area.same($0, bar)
      })
    else { return false }
    return Self.confirmed(from: start, to: end, actual: actual)
  }

  static func confirmed(from start: Double, to end: Double, actual: Double) -> Bool {
    (start < end ? actual > start : actual < start) && abs(actual - end) < 0.0001
  }
}

extension AXUIElement {
  var scrollPosition: Double? {
    guard let n = read(kAXValueAttribute) as? NSNumber, CFGetTypeID(n) != CFBooleanGetTypeID(),
      (0...1).contains(n.doubleValue)
    else { return nil }
    return n.doubleValue
  }
}

extension Observation {
  // A point may only select a captured AX scroll area. Never post a wheel event.
  func scrollArea(_ request: ScrollRequest) throws -> ElementState {
    let point = request.point(in: window.rect)
    let pid = window.window.owner.pid
    let app = AXUIElementCreateApplication(pid)
    var hit: AXUIElement?
    guard window.rect.contains(point), AXUIElementSetMessagingTimeout(app, 0.25) == .success,
      AXUIElementCopyElementAtPosition(app, Float(point.x), Float(point.y), &hit) == .success
    else { throw Refusal.stale }
    var visited = Set<AXUIElement>()
    guard (1...AXTraversal.maxDepth).contains(depth) else { throw Refusal.stale }
    for _ in 0...depth {
      try Task.checkCancellation()
      guard let node = hit, visited.insert(node).inserted, node.belongs(to: pid),
        node.same(kAXWindowAttribute, window.window.ax),
        let role = node.read(kAXRoleAttribute) as? String, role != kAXWindowRole,
        try node.subrole() != kAXSecureTextFieldSubrole
      else { throw Refusal.stale }
      if role == kAXScrollAreaRole {
        guard let observed = elements.first(where: { CFEqual($0.control.node, node) }),
          observed.frame?.contains(point) == true
        else { throw Refusal.stale }
        return observed
      }
      hit = node.element(kAXParentAttribute)
    }
    throw Refusal.forbidden
  }
}

extension ElementState {
  var selectable: Bool {
    guard text?.selection != nil, let value, !value.isEmpty else {
      return false
    }
    var writable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(
      control.node, kAXSelectedTextRangeAttribute as CFString, &writable)
      == .success && writable.boolValue
  }

  var hasScrollBar: Bool {
    guard let frame, frame.intersects(control.window.ax.bounds ?? .null) else { return false }
    return !scrollBars.isEmpty
  }
}
