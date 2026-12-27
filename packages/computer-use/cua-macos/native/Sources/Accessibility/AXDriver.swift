import AppKit
import ApplicationServices
import MacPrivateAPI

struct AXReadPending: Error {}

extension AXUIElement {
  func applicationWindows(deadline: ContinuousClock.Instant, check: () throws -> Void) throws -> [AXUIElement] {
    try WindowDiscovery.applicationWindows(deadline: deadline, check: check) {
      let remaining = ContinuousClock.now.duration(to: deadline)
      guard remaining > .zero else { throw Refusal.unavailable }
      let limit = min(AXMessaging.defaultTimeout, Float(remaining / .seconds(1)))
      try requireAXSuccess(AXUIElementSetMessagingTimeout(self, AXMessaging.timeout(limit: limit)))
      var out: CFTypeRef?
      let status = AXUIElementCopyAttributeValue(self, kAXWindowsAttribute as CFString, &out)
      return (status, out as? [AXUIElement])
    }
  }

  func checkedRead(_ attr: String, budget: AXReadBudget? = nil, allowPending: Bool = false) throws -> CFTypeRef? {
    try Self.checkedRead(budget: budget, allowPending: allowPending, setTimeout: { AXUIElementSetMessagingTimeout(self, $0) }) {
      var out: CFTypeRef?
      let status = AXUIElementCopyAttributeValue(self, attr as CFString, &out)
      return (status, out)
    }
  }

  static func checkedRead<T>(budget: AXReadBudget?, allowPending: Bool = false, setTimeout: (Float) -> AXError,
    copy: () -> (AXError, T?)) throws -> T?
  {
    let timeout = try budget?.timeout(cost: 2) ?? AXMessaging.timeout()
    try requireAXSuccess(setTimeout(timeout))
    try budget?.spend(0)
    let response = copy()
    if allowPending && response.0 == .cannotComplete { throw AXReadPending() }
    if response.0 == .apiDisabled { throw AXPermissionDenied() }
    try budget?.spend(0)
    return try axValue(response)
  }
  func read(_ attr: String) -> CFTypeRef? {
    try? checkedRead(attr)
  }
  func element(_ attr: String) -> AXUIElement? {
    try? checkedElement(attr)
  }
  func checkedElement(_ attr: String, budget: AXReadBudget? = nil) throws -> AXUIElement? {
    guard let value = try checkedRead(attr, budget: budget),
      CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
    return (value as! AXUIElement)
  }

  // A failed lookup must not make a password field look like an ordinary field.
  func subrole() throws -> String? {
    guard let result = try checkedRead(kAXSubroleAttribute) else { return nil }
    guard let role = result as? String else { throw Refusal.stale }
    return role
  }

  func enabled(for role: String) -> Bool {
    var result: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(self, kAXEnabledAttribute as CFString, &result)
    if status == .success { return result as? Bool == true }
    // NSTextView can omit AXEnabled. Require positive writability evidence in that case.
    guard [kAXTextAreaRole, kAXTextFieldRole].contains(role),
      status == .attributeUnsupported || status == .noValue
    else {
      return false
    }
    var writable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(self, kAXValueAttribute as CFString, &writable)
      == .success && writable.boolValue
  }
  func write(_ attr: String, _ value: CFTypeRef, beforeSend: () throws -> Void) throws {
    var writable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(self, attr as CFString, &writable) == .success,
      writable.boolValue
    else { throw Refusal.forbidden }
    try beforeSend()
    let status = try performAXWrite { AXUIElementSetAttributeValue(self, attr as CFString, value) }
    guard status == .success else {
      throw Refusal.unconfirmed
    }
  }
  func same(_ attr: String, _ element: AXUIElement) -> Bool {
    guard let value = read(attr) else { return false }
    return CFEqual(value, element)
  }
  func belongs(to pid: pid_t) -> Bool {
    var owner: pid_t = 0
    return AXUIElementGetPid(self, &owner) == .success && owner == pid
  }
  func actions() -> [String] {
    var names: CFArray?
    guard AXUIElementCopyActionNames(self, &names) == .success else { return [] }
    return names as? [String] ?? []
  }
}

struct ProcessRef {
  let pid: pid_t
  // NSRunningApplication.launchDate is nil for some non-LaunchServices starts.
  // Always bind the kernel process start time and uid, including for those apps.
  static func started(_ pid: pid_t) -> UInt64? {
    var info = proc_bsdinfo()
    let size = Int32(MemoryLayout.size(ofValue: info))
    guard proc_pidinfo(pid, PROC_PIDTBSDINFO, 0, &info, size) == size, info.pbi_uid == getuid(),
      info.pbi_start_tvsec > 0
    else { return nil }
    return info.pbi_start_tvsec * 1_000_000 + info.pbi_start_tvusec
  }
  let launched: UInt64
  let bundle: String
  let location: URL

  init?(_ app: NSRunningApplication) {
    guard !app.isTerminated, app.activationPolicy == .regular,
      let date = Self.started(app.processIdentifier), let id = app.bundleIdentifier,
      let url = app.bundleURL
    else { return nil }
    pid = app.processIdentifier
    launched = date
    bundle = id
    location = url.resolvingSymlinksInPath()
  }
  static func running() -> [ProcessRef] {
    NSWorkspace.shared.runningApplications.compactMap(ProcessRef.init)
  }
  var isCurrent: Bool { Self.started(pid) == launched }
  // LaunchServices can briefly omit a live process while it refreshes its
  // application list. Retry only a missing lookup. A different process,
  // a terminated app or mismatched bundle evidence always fails closed.
  static func resolve<T>(
    current: () -> Bool, pause: () -> Void = { Thread.sleep(forTimeInterval: 0.015) },
    lookup: () -> T?
  ) throws -> T {
    for attempt in 0...2 {
      try Task.checkCancellation()
      guard current() else { throw Refusal.stale }
      let app = lookup()
      guard current() else { throw Refusal.stale }
      if let app { return app }
      if attempt < 2 { pause() }
    }
    throw Refusal.unavailable
  }
  func validate() throws -> NSRunningApplication {
    let app = try Self.resolve(current: { isCurrent }) { NSRunningApplication(processIdentifier: pid) }
    guard app.processIdentifier == pid, !app.isTerminated, app.bundleIdentifier == bundle,
      app.bundleURL?.resolvingSymlinksInPath() == location
    else { throw Refusal.stale }
    return app
  }
  func windows(budget: AXReadBudget? = nil) throws -> [WindowRef] {
    guard AXIsProcessTrusted() else { throw AXPermissionDenied() }
    _ = try validate()
    let app = AXUIElementCreateApplication(pid)
    guard let list = try app.checkedRead(kAXWindowsAttribute, budget: budget) as? [AXUIElement]
    else { throw Refusal.unavailable }
    return try windowRefs(list, budget: budget)
  }

  func needsWindow(deadline: ContinuousClock.Instant, check: () throws -> Void) throws -> Bool {
    func validate() throws {
      try check()
      guard AXIsProcessTrusted() else { throw AXPermissionDenied() }
      _ = try self.validate()
    }
    let app = AXUIElementCreateApplication(pid)
    let list = try app.applicationWindows(deadline: deadline, check: validate)
    let empty = try windowRefs(list, budget: AXReadBudget(deadline: deadline)).isEmpty
    try validate()
    guard .now < deadline else { throw Refusal.unavailable }
    return empty
  }

  private func windowRefs(_ list: [AXUIElement], budget: AXReadBudget?) throws -> [WindowRef] {
    return try list.prefix(128).filter {
      try budget?.spend()
      var owner: pid_t = 0
      try requireAXSuccess(AXUIElementGetPid($0, &owner))
      guard owner == pid else { return false }
      return try $0.checkedRead(kAXRoleAttribute, budget: budget) as? String == kAXWindowRole
    }
    .map { WindowRef(owner: self, ax: $0) }
  }
}

// A number can be recycled within one process. Keep the original AX object
// even when the window moves, is parked, or has no usable screen placement.
struct AXWindowBinding<Element: Equatable>: Equatable {
  let pid: pid_t
  let launched: UInt64
  let element: Element
  let number: CGWindowID?

  func trackingNumber(_ screenID: CGWindowID?) throws -> CGWindowID {
    guard pid > 1, launched > 0, let number, number != kCGNullWindowID, number == screenID
    else { throw Refusal.stale }
    return number
  }
}

struct WindowRef {
  let owner: ProcessRef
  let binding: AXWindowBinding<AXUIElement>
  var readScope: AXReadScope<AXUIElement>?
  var readOnly: Bool { readScope?.readOnly == true }
  var ax: AXUIElement { binding.element }
  private let accepted: PrivateAcceptance?
  private static let server = WindowServerAPI()

  init(owner: ProcessRef, ax: AXUIElement, accepted: PrivateAcceptance? = nil) {
    self.owner = owner
    self.accepted = accepted
    let number = accepted.flatMap { Self.server.windowID(ax, accepted: $0) }
    binding = .init(pid: owner.pid, launched: owner.launched, element: ax, number: number)
  }

  var numberIsCurrent: Bool {
    binding.number == accepted.flatMap { Self.server.windowID(ax, accepted: $0) }
  }

  func receiverNumber(_ node: AXUIElement) -> CGWindowID? {
    accepted.flatMap { Self.server.windowID(node, accepted: $0) }
  }

  var routesTrackingByWindow: Bool {
    accepted?.mechanisms.contains(.windowPointer) == true
  }

  var keyboardTransport: (server: WindowServerAPI, accepted: PrivateAcceptance)? {
    guard let accepted, accepted.mechanisms.contains(.keyboard) else { return nil }
    return (Self.server, accepted)
  }

  func prepareTracking(_ events: [CGEvent], window: CGWindowID, bounds: CGRect) throws -> [PreparedPIDEvent] {
    guard routesTrackingByWindow, !readOnly, numberIsCurrent, binding.number == window,
      owner.isCurrent, ax.bounds == bounds else { throw Refusal.stale }
    let group = Int64(bitPattern: DispatchTime.now().uptimeNanoseconds)
    let inputs = events.map { WindowPointerEvent($0, group: $0.type == .mouseMoved ? group : nil) }
    guard let prepared = Self.server.prepareWindow(inputs, pid: owner.pid, windowID: window,
      bounds: bounds, accepted: accepted, postAllowed: CGPreflightPostEventAccess()),
      prepared.count == events.count else { throw Refusal.unavailable }
    return prepared
  }

  // AppKit can temporarily report a miniaturized document as AXDialog.
  // Only a previously validated, non-modal document may use this exception.
  static func acceptsSubrole(
    _ role: String?, minimized: Bool, knownStandard: Bool, modal: Bool?
  ) -> Bool {
    role == kAXStandardWindowSubrole
      || (minimized && knownStandard && role == kAXDialogSubrole && modal == false)
  }

  private func validateAttributes(
    minimized: Bool, knownStandard: Bool, budget: AXReadBudget
  ) throws {
    guard numberIsCurrent,
      let role = try ax.checkedRead(kAXSubroleAttribute, budget: budget) as? String,
      Self.acceptsSubrole(
        role, minimized: minimized, knownStandard: knownStandard,
        modal: role == kAXDialogSubrole && minimized && knownStandard
          ? try ax.checkedRead(kAXModalAttribute, budget: budget) as? Bool : nil),
      try ax.checkedRead(kAXMinimizedAttribute, budget: budget) as? Bool == minimized
    else { throw Refusal.stale }
  }

  func validate(
    minimized: Bool = false, knownStandard: Bool = false, budget: AXReadBudget = AXReadBudget()
  ) throws {
    do {
      try budget.spend(0)
      guard !readOnly, try owner.windows(budget: budget).contains(where: { CFEqual($0.ax, ax) })
      else { throw Refusal.stale }
      try validateAttributes(minimized: minimized, knownStandard: knownStandard, budget: budget)
      // Partial reads cannot rule out a modal sheet.
      for child in try reader.windowChildren(budget: budget) {
        guard let role = try child.checkedRead(kAXRoleAttribute, budget: budget) as? String,
          !role.isEmpty
        else { throw Refusal.unavailable }
        if role == kAXSheetRole { throw Refusal.stale }
      }
      try budget.spend(0)
    } catch is AXReadBudget.Exhausted {
      throw Refusal.unavailable
    }
  }

  func validateTreeRoot(includeMenus: Bool, budget: AXReadBudget) throws -> AXReadScope<AXUIElement> {
    do {
      try budget.spend(0)
      guard AXIsProcessTrusted() else { throw AXPermissionDenied() }
      _ = try owner.validate()
      let scope = try treeRoots(includeMenus: includeMenus, budget: budget)
      try validateAttributes(minimized: false, knownStandard: false, budget: budget)
      try budget.spend(0)
      guard AXIsProcessTrusted() else { throw AXPermissionDenied() }
      guard owner.isCurrent else { throw Refusal.stale }
      return scope
    } catch is AXReadBudget.Exhausted {
      throw Refusal.unavailable
    }
  }

  func snapshot(depth: Int, limit: Int) throws -> [Control] {
    try snapshotResult(depth: depth, limit: limit).controls
  }
  func snapshotResult(
    depth: Int, limit: Int, deadline: ContinuousClock.Instant = .now + .seconds(2),
    readBudget: AXReadBudget? = nil,
    check: @escaping () throws -> Void = {}
  ) throws
    -> AXSnapshot<Control>
  {
    try AXTraversal.validate(depth: depth, limit: limit)
    let budget = readBudget ?? AXReadBudget(recoveryCalls: limit, deadline: deadline, check: check)
    let initial = budget.calls
    let includeMenus = readScope?.menu != nil
    let scope = try validateTreeRoot(includeMenus: includeMenus, budget: budget)
    // A write-side reread has no read scope and cannot acquire one here.
    guard readScope.map({ $0 == scope }) ?? !scope.readOnly else { throw Refusal.stale }
    // Leave room for the same mandatory window checks after traversal.
    budget.reserved = initial - budget.calls
    let path = try focusPath(depth: depth, budget: budget)
    let result = try scope.project(reader, depth: depth, limit: limit, budget: budget, focusPath: path) {
      Control(window: self, node: $0.node, role: $0.role, depth: $1, identity: $0, position: $2, menu: $3)
    }
    budget.reserved = 0
    guard try validateTreeRoot(includeMenus: includeMenus, budget: budget) == scope else { throw Refusal.stale }
    return result
  }
}

struct Control {
  let window: WindowRef
  let node: AXUIElement
  let role: String
  let depth: Int
  var identity: TreeIdentity<AXUIElement>?
  var position: AXPosition<AXUIElement>?
  var menu = false
  private func validate() throws {
    try window.validate()
    guard node.belongs(to: window.owner.pid), node.same(kAXWindowAttribute, window.ax),
      node.read(kAXRoleAttribute) as? String == role,
      node.enabled(for: role),
      try node.subrole() != kAXSecureTextFieldSubrole
    else { throw Refusal.stale }
    try AXContext(window).check(window, receiver: node)
  }

  func invoke(beforeSend: () throws -> Void) throws {
    try validate()
    guard node.actions().contains(kAXPressAction) else { throw Refusal.forbidden }
    try beforeSend()
    try AXInvocation.perform {
      try node.sendAXAction(kAXPressAction)
    }
    // AX acceptance is delivery only. The caller must independently observe the effect.
  }

  // An empty text view may report AXError.noValue. Require independent
  // character and focus evidence before treating that specific reply as empty.
  var textAreaValue: String? {
    guard role == kAXTextAreaRole,
      let timeout = try? AXMessaging.timeout(),
      AXUIElementSetMessagingTimeout(node, timeout) == .success
    else { return nil }
    var raw: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(node, kAXValueAttribute as CFString, &raw)
    if status == .success { return raw as? String }
    guard status == .noValue, raw == nil,
      let count = node.read(kAXNumberOfCharactersAttribute) as? NSNumber,
      CFGetTypeID(count) == CFNumberGetTypeID(),
      TextWrite.emptyEvidence(status, count: Int(exactly: count), caret: insertionPoint)
    else { return nil }
    return ""
  }

  private func editableValue() throws -> String {
    try validate()
    guard [kAXTextAreaRole, kAXTextFieldRole].contains(role),
      try plainTextField(label: ""),
      let text = role == kAXTextAreaRole ? textAreaValue : node.read(kAXValueAttribute) as? String
    else { throw Refusal.forbidden }
    return text
  }

  func replace(expected: String, newValue: String, beforeSend: () throws -> Void) throws {
    guard expected.isEmpty, try editableValue().isEmpty else { throw Refusal.stale }
    let prior = try TextContext(self, value: expected)
    try TextWrite.validateContent(newValue, action: "setValue", role: role, caret: prior.caret)
    try node.write(kAXValueAttribute, newValue as CFString, beforeSend: beforeSend)
    guard let result = try? editableValue(), TextWrite.matches(result, newValue),
      let latest = try? TextContext(self, value: result),
      latest.document == prior.document, latest.window == prior.window, latest.focus == prior.focus,
      !newValue.contains("\n") || latest.caret != nil
    else {
      throw Refusal.unconfirmed
    }
  }

  func select(expected: String, text: String, mode: Selection, beforeSend: () throws -> Void) throws
  {
    try select(
      expected: expected, range: selectionRange(text, in: expected, selection: mode),
      beforeSend: beforeSend)
  }

  func select(expected: String, range: NSRange, beforeSend: () throws -> Void) throws {
    try TextWrite.select(expected: expected, range: range, read: {
      let value = try editableValue()
      let context = try TextContext(self, value: value)
      // TextContext exposes a selection only for this focused window and node.
      guard let selection = context.selection,
        AXUIElementCreateApplication(window.owner.pid).same(kAXFocusedUIElementAttribute, node)
      else { throw Refusal.stale }
      return (value, context.document, selection)
    }, write: { raw in
      var location = raw
      guard let payload = AXValueCreate(.cfRange, &location) else { throw Refusal.stale }
      try node.write(kAXSelectedTextRangeAttribute, payload, beforeSend: beforeSend)
    })
  }
}

extension Control {
  var insertionPoint: Int? {
    guard [kAXTextAreaRole, kAXTextFieldRole].contains(role),
      AXUIElementCreateApplication(window.owner.pid).same(kAXFocusedUIElementAttribute, node),
      let selected = node.read(kAXSelectedTextRangeAttribute),
      CFGetTypeID(selected) == AXValueGetTypeID()
    else { return nil }
    var range = CFRange()
    guard AXValueGetValue(selected as! AXValue, .cfRange, &range), range.length == 0,
      range.location >= 0
    else { return nil }
    return range.location
  }

  func insert(expected: String, at location: Int, text: String, beforeSend: () throws -> Void)
    throws
  {
    let result = try TextWrite.inserting(text, into: expected, at: location,
      multiline: role == kAXTextAreaRole)
    let prior = try TextContext(self, value: expected)
    guard prior.purpose == "typeText", prior.caret == location,
      TextWrite.matches(try editableValue(), expected), insertionPoint == location
    else { throw Refusal.stale }
    try node.write(kAXSelectedTextAttribute, text as CFString, beforeSend: beforeSend)
    let latest = try readEditor(
      expected: result, selection: NSRange(location: location + text.utf16.count, length: 0))
    guard latest.document == prior.document else { throw Refusal.unconfirmed }
  }
}

enum TextWrite {
  static func emptyEvidence(_ status: AXError, count: Int?, caret: Int?) -> Bool {
    status == .noValue && count == 0 && caret == 0
  }

  static func allowed(role: String, subrole: String?, value: String, action: String) -> Bool {
    guard subrole == nil, value.utf8.count <= 65536,
      role == kAXTextAreaRole
        || (role == kAXTextFieldRole && (value.isEmpty || action == "selectText"))
    else { return false }
    switch action {
    case "setValue": return value.isEmpty
    case "typeText": return true
    case "selectText": return !value.isEmpty
    default: return false
    }
  }

  static func validateContent(_ text: String, action: String, role: String, caret: Int?) throws {
    let multiline = role == kAXTextAreaRole && (action == "paste"
      || (action == "setValue" && caret == 0) || (action == "typeText" && caret != nil))
    try validate(text, multiline: multiline)
  }

  static func validate(_ text: String, multiline: Bool = true) throws {
    try demand(
      !text.isEmpty && text.utf8.count <= 4096
        && !text.unicodeScalars.contains {
          if $0 == "\n" { return !multiline }
          return $0 != "\u{200D}"
            && (CharacterSet.controlCharacters.contains($0)
              || CharacterSet.newlines.contains($0))
        })
  }

  static func matches(_ actual: String, _ expected: String) -> Bool {
    actual.utf16.elementsEqual(expected.utf16)
  }

  typealias SelectionState = (value: String, document: [UInt16]?, selection: NSRange)

  static func select(expected: String, range: NSRange,
    read: () throws -> SelectionState, write: (CFRange) throws -> Void
  ) throws {
    let raw = CFRange(location: range.location, length: range.length)
    _ = try self.range(raw, in: expected)
    let prior = try read()
    guard matches(prior.value, expected) else { throw Refusal.stale }
    try write(raw)
    // Identical text and offsets can belong to a different document.
    guard let latest = try? read(), latest.document == prior.document,
      matches(latest.value, expected), latest.selection == range
    else { throw Refusal.unconfirmed }
  }

  static func range(_ raw: CFRange, in value: String) throws -> NSRange {
    let count = value.utf16.count
    guard (0...count).contains(raw.location), (0...(count - raw.location)).contains(raw.length)
    else { throw Refusal.stale }
    let range = NSRange(location: raw.location, length: raw.length)
    guard let indices = Range(range, in: value),
      [indices.lowerBound, indices.upperBound].allSatisfy({
        $0 == value.endIndex || value.indices.contains($0)
      })
    else { throw Refusal.stale }
    return range
  }

  static func inserting(_ text: String, into expected: String, at offset: Int, multiline: Bool = false) throws -> String {
    try validate(text, multiline: multiline)
    let location = try range(CFRange(location: offset, length: 0), in: expected)
    let result = (expected as NSString).replacingCharacters(in: location, with: text)
    try demand(result.utf8.count <= 65536)
    _ = try range(CFRange(location: offset, length: text.utf16.count), in: result)
    return result
  }
}
