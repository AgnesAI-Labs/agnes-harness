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
    !disclosure && mechanism == kAXPressAction
      ? "AXPress"
      : before ? "collapse" : "expand"
  }

  static func mechanism(for role: String) -> String? {
    switch role {
    case kAXCheckBoxRole, kAXDisclosureTriangleRole, kAXRadioButtonRole: return kAXPressAction
    case kAXRowRole: return kAXDisclosingAttribute
    case kAXGroupRole: return kAXExpandedAttribute
    default: return nil
    }
  }

  static func read(
    role: String, pressed: Bool, value: Any?,
    read: (String) -> Any?, writable: (String) -> Bool
  ) -> Self? {
    guard let key = mechanism(for: role) else { return nil }
    if key == kAXPressAction {
      guard pressed, let bit = AXSetting.bit(value), role != kAXRadioButtonRole || !bit else {
        return nil
      }
      return Self(
        mechanism: kAXPressAction, attribute: kAXValueAttribute, before: bit,
        disclosure: role == kAXDisclosureTriangleRole)
    }
    guard let bit = AXSetting.bit(read(key)), writable(key) else { return nil }
    return Self(mechanism: key, attribute: key, before: bit)
  }
}

struct AXCatalog: Equatable {
  var path: AXPath?
  var subrole: String?
  var command: AXCommand?
  var setting: AXSetting?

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
      command: element.catalog.command, setting: element.catalog.setting, text: element.value,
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
    guard
      command != nil
        || [kAXCheckBoxRole, kAXSliderRole, kAXIncrementorRole, kAXPopUpButtonRole].contains(
          control.role)
    else { return }
    guard let path = try? AXPath.catalog(control) else {
      command = nil
      return
    }
    self.path = path
    guard node.writable(kAXValueAttribute) else { return }
    do {
      setting = AXSetting.read(
        role: control.role, value: raw,
        allowed: try node.checkedRead(kAXAllowedValuesAttribute),
        min: try node.checkedRead(kAXMinValueAttribute),
        max: try node.checkedRead(kAXMaxValueAttribute))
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
  func executeCommand(_ command: AXCommand, beforeSend: () throws -> Void) throws -> Bool {
    if command.mechanism == kAXPressAction {
      try control.invoke(beforeSend: beforeSend)
    } else {
      try control.node.write(
        command.attribute, NSNumber(value: !command.before), beforeSend: beforeSend)
    }
    try verifyReceiver()
    return AXSetting.bit(control.node.read(command.attribute)) == !command.before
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

  private func verifyReceiver() throws {
    try control.window.validate()
    guard control.node.belongs(to: control.window.owner.pid),
      control.node.same(kAXWindowAttribute, control.window.ax),
      control.node.read(kAXRoleAttribute) as? String == control.role,
      try control.node.subrole() == catalog.subrole, try AXPath(control) == catalog.path,
      ElementState(control).rawLabel == rawLabel
    else { throw Refusal.unconfirmed }
  }
}
