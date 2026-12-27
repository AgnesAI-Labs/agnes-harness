import AppKit

// The existing command and scalar executors use only fixed AX operations.
enum AXSetting: Equatable {
  case toggle(Bool)
  case range(Double, Double, Double)
  case options([String], Int)

  static func number(_ value: Any?) -> Double? {
    guard let n = value as? NSNumber, CFGetTypeID(n) == CFNumberGetTypeID(),
      abs(n.doubleValue) <= 9_007_199_254_740_991
    else { return nil }
    return n.doubleValue
  }

  static func bit(_ value: Any?) -> Bool? {
    guard let n = value as? NSNumber, n == 0 || n == 1 else { return nil }
    return n.boolValue
  }

  static func read(role: String, value: Any?, allowed: Any?, min: Any?, max: Any?) -> AXSetting? {
    switch role {
    case kAXCheckBoxRole:
      return bit(value).map(Self.toggle)
    case kAXSliderRole, kAXIncrementorRole:
      guard allowed == nil, let low = number(min), let high = number(max),
        low < high, let n = number(value), (low...high).contains(n)
      else { return nil }
      return .range(low, high, n)
    case kAXPopUpButtonRole:
      guard let choices = allowed as? [String], (2...32).contains(choices.count),
        Set(choices).count == choices.count,
        choices.allSatisfy({ !$0.isEmpty && short($0) == $0 && !PixelControl.sensitive($0) }),
        let current = value as? String,
        let index = choices.firstIndex(where: { TextWrite.matches($0, current) })
      else { return nil }
      return .options(choices, index)
    default: return nil
    }
  }

  func schema() -> Object {
    switch self {
    case .toggle(let value): return ["type": "boolean", "value": value]
    case .range(let low, let high, let value):
      return ["type": "number", "minimum": low, "maximum": high, "value": value]
    case .options(let options, let current):
      return [
        "type": "enum", "value": options[current],
        "options": options,
      ]
    }
  }

  func resolve(_ r: Object) throws -> CFTypeRef {
    switch self {
    case .toggle(let old):
      guard let n = r["value"] as? NSNumber, CFGetTypeID(n) == CFBooleanGetTypeID(),
        n.boolValue != old
      else { throw Refusal.forbidden }
      return n
    case .range(let low, let high, let old):
      guard let n = Self.number(r["value"]), (low...high).contains(n), n != old
      else { throw Refusal.forbidden }
      return NSNumber(value: n)
    case .options(let choices, let old):
      guard let value = r["value"] as? String, let index = choices.firstIndex(where: { TextWrite.matches($0, value) }),
        choices.indices.contains(index), index != old
      else { throw Refusal.forbidden }
      return choices[index] as CFString
    }
  }
}

struct AXCommand: Equatable {
  let mechanism: String
  let attribute: String
  let before: Bool
  var disclosure = false
  var name: String {
    if !disclosure && (mechanism == kAXPressAction || mechanism == kAXPickAction) { return mechanism }
    return before ? "collapse" : "expand"
  }

  static func mechanism(for role: String) -> String? {
    switch role {
    case kAXCheckBoxRole, kAXDisclosureTriangleRole, kAXRadioButtonRole: return kAXPressAction
    case kAXRowRole: return kAXDisclosingAttribute
    case kAXGroupRole: return kAXExpandedAttribute
    default: return nil
    }
  }

  // Only an unselected radio has the same observable transition for Pick
  // and Press. A checkbox toggle or disclosure cannot be inferred from Pick.
  static func activation(role: String, action: String, value: Any?) -> Self? {
    guard mechanism(for: role) == kAXPressAction,
      action == kAXPressAction || (action == kAXPickAction && role == kAXRadioButtonRole),
      let bit = AXSetting.bit(value), role != kAXRadioButtonRole || !bit
    else { return nil }
    return Self(mechanism: action, attribute: kAXValueAttribute, before: bit,
      disclosure: role == kAXDisclosureTriangleRole)
  }

  static func read(
    role: String, pressed: Bool, value: Any?,
    read: (String) -> Any?, writable: (String) -> Bool
  ) -> Self? {
    guard let key = mechanism(for: role) else { return nil }
    if key == kAXPressAction {
      return pressed ? activation(role: role, action: key, value: value) : nil
    }
    guard let bit = AXSetting.bit(read(key)), writable(key) else { return nil }
    return Self(mechanism: key, attribute: key, before: bit)
  }

  func execute(
    press: () throws -> Void, pick: () throws -> Void,
    write: (String, Bool) throws -> Void, readBack: (String) throws -> Any?
  ) throws -> Bool {
    switch mechanism {
    case kAXPressAction: try press()
    case kAXPickAction: try pick()
    case kAXDisclosingAttribute, kAXExpandedAttribute:
      guard mechanism == attribute else { throw Refusal.forbidden }
      try write(attribute, !before)
    default: throw Refusal.forbidden
    }
    guard let after = try AXSetting.bit(readBack(attribute)) else { return false }
    let matches = after != before
    try AXInvocation.current?.recordDefaultReadback(mechanism, matches: matches)
    return matches
  }
}

// A one-step action has no value argument. The control decides its step
// size, so verify direction and the original bounds without synthesizing a set.
struct AXAdjustment {
  let name: String
  private let low, high, value: Double

  init(_ entry: AXActionCatalog.Entry, range: AXSetting?) throws {
    guard entry.route == .known, entry.admission != .disabled,
      case .range(let low, let high, let value) = range,
      low.isFinite, high.isFinite, low <= value, value <= high,
      (entry.name == kAXIncrementAction && value < high)
        || (entry.name == kAXDecrementAction && value > low) else { throw Refusal.forbidden }
    name = entry.name
    self.low = low
    self.high = high
    self.value = value
  }

  func execute(beforeSend: () throws -> Void, send: (String) throws -> AXError,
    read: () throws -> AXSetting?) throws -> Bool {
    try beforeSend()
    try AXInvocation.perform { try send(name) }
    guard case .range(let min, let max, let after) = try read(),
      min == low, max == high, (low...high).contains(after) else { return false }
    return name == kAXIncrementAction ? after > value : after < value
  }
}

// Supplied only by a separate, one-shot human review. The signed call binds
// the lease, target, snapshot, exact name, live list and grant generation.
// Neither that signature nor an entry's admission flag proves containment.
final class AXNativeAction {
  struct Scope: Equatable {
    let binding: AXInvocation.Binding
    let installation, version: Data
    let pid: pid_t
    let launched: UInt64
    let allowedEffect: Data
  }

  private let invocation: AXInvocation
  private let scope: Scope
  private let expires: ContinuousClock.Instant
  private let current: () throws -> Scope?
  private let readBack: () throws -> Bool
  private var consumed = false

  // The trusted reviewer owns both probes. A missing scope means the
  // installation or effect boundary could not be independently verified.
  init(invocation: AXInvocation, scope: Scope, expires: ContinuousClock.Instant,
    current: @escaping () throws -> Scope?, readBack: @escaping () throws -> Bool
  ) throws {
    guard !scope.installation.isEmpty, !scope.version.isEmpty, !scope.allowedEffect.isEmpty,
      scope.pid > 0, scope.launched > 0, expires > .now else { throw Refusal.forbidden }
    self.invocation = invocation
    self.scope = scope
    self.expires = expires
    self.current = current
    self.readBack = readBack
  }

  func execute(_ call: MethodCall, lease: String, pid: pid_t, launched: UInt64,
    catalog: () throws -> AXActionCatalog, beforeSend: () throws -> Void,
    send: (String) throws -> AXError
  ) throws -> Bool {
    guard !consumed else { throw Refusal.forbidden }
    consumed = true
    guard AXInvocation.current === invocation, invocation.matches(call),
      scope.binding == AXInvocation.Binding(call),
      scope.pid == pid, scope.launched == launched, expires > .now else { throw Refusal.stale }
    let entry = try call.boundAction(lease: lease, catalog: catalog())
    guard entry.route == .native else { throw Refusal.forbidden }
    try beforeSend()
    guard try current() == scope, expires > .now else { throw Refusal.stale }
    try AXInvocation.perform { try send(entry.name) }
    guard try current() == scope, try readBack() else { throw Refusal.unconfirmed }
    return true
  }
}

struct AXCatalog: Equatable {
  var path: AXPath?
  var subrole: String?
  var command: AXCommand?
  var setting: AXSetting?
  private(set) var adjustmentRange: AXSetting?
  // Keep invoke-only evidence out of click, pointer and performAction admission.
  fileprivate var pickCandidate: AXCommand?

  // Discovery is on demand. Building a tree must not probe every attribute
  // of every node or turn a transient AX failure into an empty action list.
  static func live(
    _ element: ElementState,
    admission: (String, AXActionCatalog.Route) -> AXActionCatalog.Admission = { _, _ in .unverified }
  ) throws -> AXActionCatalog {
    let node = element.control.node
    guard !PixelControl.sensitive(element.label), try node.subrole() != kAXSecureTextFieldSubrole
    else { throw Refusal.forbidden }
    guard let role = try node.checkedRead(kAXRoleAttribute) as? String,
      TextWrite.matches(role, element.control.role) else { throw Refusal.stale }

    var actions: CFArray?
    var attributes: CFArray?
    let actionStatus = AXUIElementCopyActionNames(node, &actions)
    let names = try AXActionCatalog.strings(actionStatus, actions)
    let attributeStatus = AXUIElementCopyAttributeNames(node, &attributes)
    let keys = try AXActionCatalog.strings(attributeStatus, attributes)
    return try AXActionCatalog(
      role: role, actions: names, attributes: keys, enabled: element.enabled,
      command: element.catalog.command ?? element.catalog.pickCandidate,
      setting: element.catalog.setting, text: element.value,
      writable: { key in
        var flag = DarwinBoolean(false)
        try requireAXSuccess(AXUIElementIsAttributeSettable(node, key as CFString, &flag))
        return flag.boolValue
      }, admission: admission)
  }

  static func schema(for action: String) throws -> Object {
    try AXActionCatalog.schema(for: action)
  }

  init(_ control: Control, enabled: Bool, pressed: Bool, label: String) {
    let node = control.node
    guard enabled, !PixelControl.sensitive(label),
      [
        kAXCheckBoxRole, kAXDisclosureTriangleRole, kAXRadioButtonRole, kAXRowRole, kAXGroupRole,
        kAXSliderRole, kAXIncrementorRole, kAXPopUpButtonRole,
      ].contains(control.role),
      node.same(kAXWindowAttribute, control.window.ax)
    else { return }
    do {
      subrole = try node.subrole()
      guard
        subrole == nil
          || (control.role == kAXRowRole
            && [kAXTableRowSubrole, kAXOutlineRowSubrole].contains(subrole ?? ""))
      else { return }
    } catch { return }
    let raw = node.read(kAXValueAttribute)
    command = AXCommand.read(
      role: control.role, pressed: pressed, value: raw,
      read: { node.read($0) }, writable: node.writable)
    if !pressed {
      pickCandidate = AXCommand.activation(role: control.role, action: kAXPickAction, value: raw)
    }
    guard
      command != nil || pickCandidate != nil
        || [kAXCheckBoxRole, kAXSliderRole, kAXIncrementorRole, kAXPopUpButtonRole].contains(
          control.role)
    else { return }
    guard let path = try? AXPath.catalog(control) else {
      command = nil
      pickCandidate = nil
      return
    }
    self.path = path
    guard pickCandidate == nil else { return }
    let writable = node.writable(kAXValueAttribute)
    guard writable || control.role == kAXSliderRole || control.role == kAXIncrementorRole else { return }
    do {
      let observed = AXSetting.read(
        role: control.role, value: raw,
        allowed: try node.checkedRead(kAXAllowedValuesAttribute),
        min: try node.checkedRead(kAXMinValueAttribute),
        max: try node.checkedRead(kAXMaxValueAttribute))
      if writable { setting = observed }
      if case .range = observed { adjustmentRange = observed }
    } catch { setting = nil }
  }
}

extension AXUIElement {
  func writable(_ name: String) -> Bool {
    var writable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(self, name as CFString, &writable) == .success
      && writable.boolValue
  }
}

extension ElementState {
  func executeCommand(_ command: AXCommand, beforeReadback: () throws -> Void = {},
    beforeSend: () throws -> Void) throws -> Bool {
    guard command == catalog.command || command == catalog.pickCandidate else { throw Refusal.forbidden }
    return try command.execute(
      press: { try control.invoke(beforeSend: beforeSend) },
      pick: {
        try control.window.validate()
        try validate()
        guard try AXCatalog.live(self).defaultCommand() == command else { throw Refusal.stale }
        try beforeSend()
        try AXInvocation.perform(kAXPickAction) {
          try control.node.sendAXAction(kAXPickAction)
        }
      },
      write: { try control.node.write($0, NSNumber(value: $1), beforeSend: beforeSend) },
      readBack: {
        try beforeReadback()
        try verifyReceiver()
        return control.node.read($0)
      })
  }

  func adjust(_ change: AXAdjustment, beforeSend: () throws -> Void) throws -> Bool {
    try change.execute(beforeSend: beforeSend, send: { action in
      try control.node.sendAXAction(action)
    }, read: {
      let current = try verifyReceiver()
      guard current.enabled, current.catalog.path == catalog.path
      else { throw Refusal.unconfirmed }
      return current.catalog.adjustmentRange
    })
  }

  func setScalar(_ request: Object, beforeSend: () throws -> Void) throws -> Bool {
    guard let setting = catalog.setting else { throw Refusal.forbidden }
    let expected = try setting.resolve(request)
    try control.node.write(kAXValueAttribute, expected, beforeSend: beforeSend)
    try verifyReceiver()
    let actual = try control.node.checkedRead(kAXValueAttribute)
    switch setting {
    case .toggle: return AXSetting.bit(actual) == AXSetting.bit(expected)
    case .range: return AXSetting.number(actual) == AXSetting.number(expected)
    case .options:
      guard let text = actual as? String, let value = expected as? String else { return false }
      return TextWrite.matches(text, value)
    }
  }

  @discardableResult
  private func verifyReceiver() throws -> ElementState {
    try control.window.validate()
    guard control.node.belongs(to: control.window.owner.pid),
      control.node.same(kAXWindowAttribute, control.window.ax),
      control.node.read(kAXRoleAttribute) as? String == control.role,
      try control.node.subrole() == catalog.subrole, try AXPath(control) == catalog.path
    else { throw Refusal.unconfirmed }
    let current = ElementState(control)
    guard current.rawLabel == rawLabel else { throw Refusal.unconfirmed }
    return current
  }
}
