import AppKit

// A single element's observed candidates. This is never a dispatch permit.
struct AXActionCatalog: Equatable {
  enum Route: Equatable {
    case known, native
    case attribute(role: String, name: String)
  }

  enum Admission { case disabled, unverified, requiresApproval, approved }

  struct Entry: Equatable {
    let name: String
    let route: Route
    let admission: Admission
    var canRequest: Bool { admission == .requiresApproval || admission == .approved }
    var canExecute: Bool { admission == .approved }
  }

  let entries: [Entry]
  var names: [String] { entries.map(\.name) }
  private let role: String
  private let advertisedDefault: String?
  private let command: AXCommand?
  private let setting: AXSetting?
  private let text: String?

  static func strings(_ status: AXError, _ result: CFArray?) throws -> [String] {
    try requireAXSuccess(status)
    guard let names = result as? [String] else { throw Refusal.unavailable }
    return names
  }

  init(
    role: String, actions: [String], attributes: [String] = [], enabled: Bool = true,
    command: AXCommand? = nil, setting: AXSetting? = nil, text: String? = nil,
    writable: (String) throws -> Bool = { _ in false },
    admission: (String, Route) -> Admission = { _, _ in .unverified }
  ) throws {
    self.role = role
    self.command = command
    // Select before filtering. A shadowed or disabled Press must fail its
    // own checks, never turn into permission to try a different action.
    advertisedDefault = actions.contains(kAXPressAction) ? kAXPressAction
      : actions.contains(kAXPickAction) ? kAXPickAction : nil
    self.setting = setting
    self.text = text
    var rows = [Entry]()
    var seen = Set<String>()
    func append(_ name: String, _ route: Route) {
      guard seen.insert(name).inserted else { return }
      rows.append(Entry(name: name, route: route, admission: enabled ? admission(name, route) : .disabled))
    }

    // A native export cannot create an attribute write or a legacy command.
    // Never pick a winner between two spellings or a colliding attribute.
    // Folding is only for detecting conflicts. Dispatch uses the original.
    var conflicts = Self.conflicts(in: actions)
    conflicts.insert(Self.collisionKey(role))
    conflicts.formUnion(attributes.map(Self.collisionKey))
    for action in actions {
      guard let route = Self.nativeRoute(action), !conflicts.contains(action.lowercased()) else { continue }
      append(action, route)
    }
    let ambiguousKeys = Self.conflicts(in: attributes)
    var settable = Set<String>()
    var probed = Set<String>()
    for key in attributes {
      guard Self.wireName(key), !ambiguousKeys.contains(key.lowercased()), probed.insert(key).inserted
      else { continue }
      let name = "\(role).\(key).Set"
      guard Self.wireName(name) else { continue }
      let kind = Self.setters[name]
      guard kind != nil || (key == kAXDisclosingAttribute && command?.mechanism == key),
        try writable(key) else { continue }
      settable.insert(key)
      guard let kind else { continue }
      if key == kAXValueAttribute {
        switch (kind, setting) {
        case (.boolean, .toggle), (.number, .range): break
        case (.string, _) where text != nil: break
        default: continue
        }
      }
      if kind == .range && text == nil { continue }
      append(name, .attribute(role: role, name: key))
    }
    if let command, command.mechanism != kAXPickAction,
      command.mechanism == kAXPressAction ? seen.contains(kAXPressAction) : settable.contains(command.mechanism) {
      append(command.name, .known)
    }
    entries = rows
  }

  // Only absence is a no-op. A present default still requires the matching
  // snapshot effect and the caller's normal review and dispatch checks.
  func defaultCommand() throws -> AXCommand? {
    guard let action = advertisedDefault else { return nil }
    guard try resolve(action).route == .known, let command,
      AXCommand.activation(role: role, action: action, value: command.before) == command
    else { throw Refusal.forbidden }
    return command
  }

  // Preparation only. The caller verifies the same live catalog, target,
  // effect and current one-time approval again at the dispatch boundary.
  func resolve(_ action: String, argument: Any? = nil) throws -> Entry {
    guard let entry = entries.first(where: { TextWrite.matches($0.name, action) }) else { throw Refusal.stale }
    guard entry.admission != .disabled else { throw Refusal.forbidden }
    guard case let .attribute(_, key) = entry.route else {
      guard argument == nil else { throw Refusal.invalidRequest }
      return entry
    }
    guard let argument, let kind = Self.setters[entry.name] else { throw Refusal.invalidRequest }
    switch kind {
    case .boolean, .number:
      if key == kAXValueAttribute {
        guard let setting else { throw Refusal.stale }
        _ = try setting.resolve(["value": argument])
      } else {
        guard let bit = argument as? NSNumber, CFGetTypeID(bit) == CFBooleanGetTypeID()
        else { throw Refusal.invalidRequest }
      }
    case .string:
      guard let value = argument as? String else { throw Refusal.invalidRequest }
      try TextWrite.validate(value, multiline: role == kAXTextAreaRole)
    case .point, .size:
      guard let fields = argument as? Object else { throw Refusal.invalidRequest }
      // Only the nested argument is supplied here. Apply the corresponding
      // window operation's bounds without accepting any target identifiers.
      try kind.validateGeometry(fields)
    case .range:
      guard let fields = argument as? Object, let text else { throw Refusal.invalidRequest }
      try fields.fields(["location", "length"])
      let range = try CFRange(location: fields.number("location"), length: fields.number("length"))
      _ = try TextWrite.range(range, in: text)
    }
    return entry
  }

  // Keep the name-only rules in sync with the Mac provider's macos-ax-1
  // catalog. No AX, snapshot, process or permission lookups occur here.
  private static func wireName(_ name: String) -> Bool {
    // MethodCall signs ASCII members and reads the action with Object.string.
    !name.isEmpty && name.utf8.count <= 4096 && name.utf8.allSatisfy { $0 < 128 }
  }

  private static func collisionKey(_ name: String) -> String {
    if name.utf8.allSatisfy({ $0 < 128 }) { return name.lowercased() }
    let folded = name.precomposedStringWithCompatibilityMapping.lowercased()
    return String(folded.unicodeScalars.filter { !$0.properties.isDefaultIgnorableCodePoint })
  }

  private static func conflicts(in names: [String]) -> Set<String> {
    // Set<String> would collapse canonically equivalent but byte-distinct
    // native spellings before we could reject the collision.
    var spellings = [String: String]()
    var conflicts = Set<String>()
    for name in names {
      let key = collisionKey(name)
      if let prior = spellings.updateValue(name, forKey: key), !prior.utf8.elementsEqual(name.utf8) {
        conflicts.insert(key)
      }
    }
    return conflicts
  }

  private static let known: Set<String> = [
    "AXPress", "AXPick", "AXShowMenu", "AXIncrement", "AXDecrement",
    "AXConfirm", "AXCancel", "AXRaise", "AXZoomWindow",
  ]
  private static let setters: [String: Argument] = [
    "AXCheckBox.AXValue.Set": .boolean, "AXSlider.AXValue.Set": .number,
    "AXIncrementor.AXValue.Set": .number, "AXTextField.AXValue.Set": .string,
    "AXTextArea.AXValue.Set": .string, "AXGroup.AXExpanded.Set": .boolean,
    "AXWindow.AXMinimized.Set": .boolean, "AXWindow.AXPosition.Set": .point,
    "AXWindow.AXSize.Set": .size, "AXTextField.AXSelectedTextRange.Set": .range,
    "AXTextArea.AXSelectedTextRange.Set": .range,
  ]
  private static let reserved: Set<String> = {
    let protectedNames = [
      "AX", "AXCloseButton", "AXZoomButton", "AXMinimizeButton", "AXDefaultButton", "AXCancelButton",
      "Press", "Pick", "ShowMenu", "Increment", "Decrement", "Confirm", "Cancel", "Raise", "ZoomWindow",
      "SetValue", "SelectText", "Invoke", "Activate", "Show", "CloseWindow", "MoveWindow", "ResizeWindow",
      "RestoreWindow", "MinimizeWindow", "Paste", "TypeText", "Send", "Submit", "Delete", "Overwrite",
      "Close", "expand", "collapse", "AXClose", "AXActivate", "AXPaste", "AXSend", "AXSubmit", "AXDelete",
      "AXOverwrite", "AXCloseWindow", "AXMoveWindow", "AXResizeWindow", "AXMinimizeWindow", "AXRestoreWindow",
      "AXInvoke", "AXSelectText", "AXTypeText", "AXShow",
      "AXExpand", "AXCollapse", "AXFullScreenButton",
      "AXHelp", "AXURL", "AXPlaceholderValue", "AXIndex", "AXRows", "AXModal", "AXNumberOfCharacters",
      "AXMenuBar", "AXMenuItemCmdChar", "AXMenuItemCmdModifiers",
      "AXTitle", "AXDescription", "AXRole", "AXSubrole", "AXParent", "AXChildren", "AXWindows",
      "AXFocused", "AXFocusedWindow", "AXFocusedUIElement", "AXMain", "AXEnabled", "AXSelected",
      "AXSelectedText", "AXSelectedChildren", "AXSelectedRows", "AXSelectedColumns", "AXSelectedCells",
      "AXSelectedTextRanges", "AXVisibleCharacterRange", "AXOrientation", "AXSortDirection", "AXDisclosing",
      "AXFrontmost", "AXHidden", "AXElementBusy", "AXIdentifier", "AXDocument", "AXAllowedValues",
      "AXMinValue", "AXMaxValue", "AXButton", "AXApplication", "AXRow", "AXMenu", "AXMenuItem",
    ]
    let parts = setters.keys.flatMap { name -> [String] in
      let fields = name.split(separator: ".").map(String.init)
      // Missing separators must not turn a registered write into an action.
      return fields + [fields.joined(), fields.suffix(2).joined()]
    }
    return Set(known.union(protectedNames).union(parts).map { $0.lowercased() })
  }()

  private static func nativeRoute(_ action: String) -> Route? {
    guard wireName(action),
      action.wholeMatch(of: #/[A-Za-z][A-Za-z0-9]*/#) != nil else { return nil }
    if known.contains(action) { return .known }
    let lower = action.lowercased()
    guard !reserved.contains(lower), !lower.hasPrefix("axset"), !lower.hasPrefix("set") else { return nil }
    return .native
  }

  static func schema(for action: String) throws -> Object {
    guard wireName(action) else { throw Refusal.invalidRequest }
    let kind = setters[action]
    guard kind != nil || action == "expand" || action == "collapse" || nativeRoute(action) != nil
    else { throw Refusal.invalidRequest }
    return [
      "type": "object", "properties": ["argument": kind?.schema ?? ["not": Object()]],
      "required": kind == nil ? [String]() : ["argument"], "additionalProperties": false,
    ]
  }

  private enum Argument {
    case boolean, string, number, point, size, range

    private static let position = -65535...65535
    private static let dimension = 1...65535

    func validateGeometry(_ fields: Object) throws {
      let keys: Set<String> = self == .point ? ["x", "y"] : ["width", "height"]
      let bounds = self == .point ? Self.position : Self.dimension
      try fields.fields(keys)
      for key in keys {
        guard let number = fields[key] as? NSNumber, CFGetTypeID(number) == CFNumberGetTypeID(),
          let value = Int(exactly: number), bounds.contains(value) else { throw Refusal.invalidRequest }
      }
    }

    var schema: Object {
      func pair(_ first: String, _ second: String, _ range: ClosedRange<Int>) -> Object {
        let item: Object = ["type": "integer", "minimum": range.lowerBound, "maximum": range.upperBound]
        return ["type": "object", "properties": [first: item, second: item],
          "required": [first, second], "additionalProperties": false]
      }
      switch self {
      case .boolean: return ["type": "boolean"]
      case .string: return ["type": "string"]
      case .number: return ["type": "number"]
      case .point: return pair("x", "y", Self.position)
      case .size: return pair("width", "height", Self.dimension)
      case .range: return pair("location", "length", 0...9_007_199_254_740_991)
      }
    }
  }
}
