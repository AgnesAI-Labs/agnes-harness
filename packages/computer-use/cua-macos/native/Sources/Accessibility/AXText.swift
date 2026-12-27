import AppKit
import ApplicationServices
import Foundation

// Model-facing accessibility text used by state observations. Native AX
// references and decimal element indices remain owned by the observation.
import AppKit
import ApplicationServices
import Foundation
import MacPrivateAPI

// Accessibility text with decimal element references for state observations.
struct AXTextNode {
  var index: Int?
  var role: String
  var title: String?
  var value: String?
  var description: String?
  var actions: [String]
  var enabled: Bool?
  var valueWritable: Bool?
  var selectionWritable: Bool?
  var selected: Bool?
  var selectedRange: CFRange?
  var selectedText: String?
  var subrole: String? = nil
  var placeholder: String? = nil
  var help: String? = nil
  var identifier: String? = nil
  var url: String? = nil
  var focused: Bool? = nil
  var expanded: Bool? = nil
  var bounds: CGRect? = nil
  var invalidSelection = false
  var secure = false

  static let textRoles: Set<String> = ["AXTextField", "AXTextArea", "AXComboBox", "AXStaticText"]
  static let valueRoles: Set<String> = [
    "AXTextField", "AXTextArea", "AXComboBox", "AXSlider", "AXStepper", "AXIncrementor",
    "AXCheckBox", "AXRadioButton",
  ]

  mutating func validateSelection() {
    guard let range = selectedRange, let value else { return }
    let length = value.utf16.count
    if range.location > length || range.length > length - range.location {
      selectedRange = nil
      selectedText = nil
      invalidSelection = true
    }
  }

  var hasMeaning: Bool {
    [title, value, description, placeholder, help, identifier, url,
     ["AXUnknown", "AXHostingView"].contains(subrole ?? "") ? nil : subrole]
      .contains { !($0?.isEmpty ?? true) }
      || enabled == false || selected == true || focused == true || expanded != nil
  }

  var transparent: Bool {
    guard role == "AXGroup" || role == "AXScrollArea" else { return false }
    return !hasMeaning && valueWritable != true && selectionWritable != true
      && actions.allSatisfy { ["AXShowMenu", "AXScrollToVisible", "AXCancel"].contains($0) }
  }

  var addressable: Bool {
    !secure && enabled != false && (!actions.isEmpty || valueWritable == true || selectionWritable == true)
  }

  var omitted: Bool {
    secure || transparent
      || (!addressable && !hasMeaning && role != "AXWindow" && role != "AXSheet")
  }
}

enum AXTextFormatter {
  static func actionName(_ raw: String) -> String {
    if raw.hasPrefix("Name:"), let end = raw.range(of: "\nTarget:") {
      return String(raw[raw.index(raw.startIndex, offsetBy: 5)..<end.lowerBound])
    }
    return raw.hasPrefix("AX") ? String(raw.dropFirst(2)) : raw
  }

  static func line(_ node: AXTextNode, level: Int, details: Bool = false) -> String {
    let id = node.index.map { "[\($0)] " } ?? ""
    return String(repeating: "  ", count: level) + "- " + id + body(node, details: details)
  }

  static func body(_ node: AXTextNode, details: Bool, inlineFocusAndSelection: Bool = true) -> String {
    func singleLineRole(_ name: String) -> String {
      !inlineFocusAndSelection && name.contains(where: \.isNewline) ? String(reflecting: name) : name
    }
    var line = singleLineRole(node.role)
    if let subrole = node.subrole, !subrole.isEmpty, subrole != "AXUnknown", subrole != node.role,
      details || !["AXStandardWindow", "AXHostingView"].contains(subrole)
    {
      line += " subrole=\(singleLineRole(subrole))"
    }
    if node.enabled == false { line += " disabled" }
    if inlineFocusAndSelection, node.focused == true { line += " focused" }
    if let expanded = node.expanded { line += " expanded=\(expanded)" }
    if node.selected == true { line += " selected" }
    else if details, let selected = node.selected { line += " selected=\(selected)" }
    if AXTextNode.valueRoles.contains(node.role) {
      line += " valueWritable=\(node.valueWritable.map(String.init) ?? "unknown")"
    }
    if inlineFocusAndSelection, AXTextNode.textRoles.contains(node.role),
      node.role != "AXStaticText" || node.selectionWritable == true || details
    {
      line += " selectionWritable=\(node.selectionWritable.map(String.init) ?? "unknown")"
    }
    var seen: Set<String> = []
    func field(_ value: String?, prefix: String, deduplicate: Bool = true) {
      guard let value, !value.isEmpty else { return }
      let unique = seen.insert(value).inserted
      guard !deduplicate || unique else { return }
      line += prefix + String(reflecting: value)
    }
    field(node.title, prefix: " ")
    if node.title?.isEmpty != false && !details { field(node.description, prefix: " ") }
    if let value = node.value, value.isEmpty, AXTextNode.valueRoles.contains(node.role) {
      line += " value=\"\""
    } else if node.value == nil && AXTextNode.valueRoles.contains(node.role) {
      line += " value=unavailable"
    } else {
      field(node.value, prefix: " = ", deduplicate: false)
    }
    field(node.placeholder, prefix: " placeholder=", deduplicate: false)
    field(node.description, prefix: " description=")
    field(node.help, prefix: " help=")
    field(node.url, prefix: " url=", deduplicate: false)
    if details || seen.isEmpty { field(node.identifier, prefix: " id=") }
    if inlineFocusAndSelection {
      if node.invalidSelection { line += " selection=unavailable" }
      else if let range = node.selectedRange { line += " selection=[\(range.location),\(range.length)]" }
      if let text = node.selectedText, !text.isEmpty { line += " selectedText=\(String(reflecting: text))" }
    }
    var actions: [String] = []
    for raw in node.actions {
      let name = actionName(raw)
      if !details && ["Press", "Pick", "ShowMenu", "ScrollToVisible"].contains(name) { continue }
      let displayed = details ? String(reflecting: raw) : String(reflecting: name)
      if !actions.contains(displayed) { actions.append(displayed) }
    }
    if !actions.isEmpty { line += " actions=[\(actions.joined(separator: ","))]" }
    if details, node.index != nil {
      if let bounds = node.bounds {
        line += " bounds=[\(Double(bounds.origin.x)),\(Double(bounds.origin.y)),\(Double(bounds.width)),\(Double(bounds.height))]"
      } else {
        line += " bounds=unavailable"
      }
    }
    return line
  }

  static let incompleteDiscovery = "Window discovery incomplete. Some children could not be read."

  static func unreadableChildLine(level: Int, positioned: Bool) -> String {
    String(repeating: "  ", count: level) + (positioned ? "[One child could not be read.]" : "[Child list incomplete.]")
  }

  static func truncation(maxElements: Int?, maxDepth: Int?) -> String {
    var limits: [String] = []
    if let maxElements { limits.append("maxElements=\(maxElements)") }
    if let maxDepth { limits.append("maxDepth=\(maxDepth)") }
    return "Accessibility tree truncated (\(limits.joined(separator: ", "))). Select a narrower window or increase these provider limits before reading again."
  }
}

// Read the AX fields exposed in getState. Optional attributes are missing,
// not evidence of an empty control; a failed required read aborts the node.
struct AXNodeReader {
  static let names = [
    "AXRole", "AXTitle", "AXValue", "AXPlaceholderValue", "AXDescription", "AXEnabled",
    "AXIdentifier", "AXPosition", "AXSize", "AXChildren", "AXSelected", "AXSelectedText",
    "AXSelectedTextRange", "AXSubrole", "AXHelp", "AXURL", "AXFocused", "AXExpanded",
  ]
  static let optional: Set<String> = [
    "AXValue", "AXTitle", "AXDescription", "AXIdentifier", "AXPlaceholderValue", "AXSubrole",
    "AXHelp", "AXURL", "AXFocused", "AXExpanded", "AXEnabled", "AXSelected", "AXSelectedText",
    "AXSelectedTextRange", "AXPosition", "AXSize", "AXMain", "AXMinimized",
  ]
  let check: () throws -> Void
  let timeout: Float

  init(check: @escaping () throws -> Void = {}, timeout: Float = AXMessaging.defaultTimeout) {
    self.check = check
    self.timeout = timeout
  }

  func prepare(_ element: AXUIElement) throws {
    try check()
    let status = try AXUIElementSetMessagingTimeout(element, AXMessaging.timeout(limit: timeout))
    if status == .apiDisabled { throw AXPermissionDenied() }
    guard status == .success else { throw Refusal.unavailable }
  }

  func failure(_ error: AXError, _ attribute: String) -> Error {
    if error == .apiDisabled { return AXPermissionDenied() }
    if error == .invalidUIElement { return Refusal.stale }
    return Refusal.unavailable
  }

  private func absent(_ error: AXError) -> Bool {
    error == .attributeUnsupported || error == .noValue || error == .notImplemented
  }

  func attribute(_ element: AXUIElement, _ name: String) throws -> CFTypeRef? {
    try prepare(element)
    var raw: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(element, name as CFString, &raw)
    try check()
    if absent(status) { return nil }
    if status == .failure && Self.optional.contains(name) { return nil }
    guard status == .success else { throw failure(status, name) }
    return raw
  }

  private func stringValue(_ raw: CFTypeRef?, _ name: String) throws -> String? {
    guard let raw else { return nil }
    guard CFGetTypeID(raw) == CFStringGetTypeID() else { throw Refusal.unavailable }
    return raw as? String
  }

  private func booleanValue(_ raw: CFTypeRef?, _ name: String) throws -> Bool? {
    guard let raw else { return nil }
    guard CFGetTypeID(raw) == CFBooleanGetTypeID() else { throw Refusal.unavailable }
    return (raw as? NSNumber)?.boolValue
  }

  private static let batchNames = [
    "AXRole", "AXTitle", "AXValue", "AXPlaceholderValue", "AXDescription", "AXEnabled",
    "AXIdentifier", "AXPosition", "AXSize", "AXChildren", "AXSelected", "AXSelectedText",
    "AXSelectedTextRange", "AXSubrole", "AXHelp", "AXURL", "AXFocused", "AXExpanded",
  ]

  private static func batchValue(_ value: CFTypeRef, name: String) throws -> CFTypeRef? {
    if CFGetTypeID(value) == CFNullGetTypeID() { return nil }
    if CFGetTypeID(value) == AXValueGetTypeID() {
      let wrapped = unsafeDowncast(value, to: AXValue.self)
      if AXValueGetType(wrapped) == .axError {
        var error = AXError.success
        guard AXValueGetValue(wrapped, .axError, &error), error != .success else {
          throw Refusal.unavailable
        }
        if error == .attributeUnsupported || error == .noValue || error == .notImplemented
          || (error == .failure && AXNodeReader.optional.contains(name))
        {
          return nil
        }
        if error == .apiDisabled { throw AXPermissionDenied() }
        if error == .invalidUIElement { throw Refusal.stale }
        throw Refusal.unavailable
      }
    }
    return value
  }

  private func metadata(_ element: AXUIElement) throws -> [String: CFTypeRef]? {
    try prepare(element)
    var output: CFArray?
    let status = AXUIElementCopyMultipleAttributeValues(
      element, Self.batchNames as CFArray, [], &output)
    try check()
    if status == .notImplemented || status == .attributeUnsupported { return nil }
    guard status == .success else { throw failure(status, "node attributes") }
    guard let output, CFArrayGetCount(output) == Self.batchNames.count else {
      throw Refusal.unavailable
    }
    let values = output as [AnyObject]
    return Dictionary(uniqueKeysWithValues: zip(Self.batchNames, values))
  }

  func children(_ element: AXUIElement, limit: Int) throws -> (entries: [AXUIElement?], incomplete: Bool, limited: Bool) {
    try prepare(element)
    var raw: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(element, "AXChildren" as CFString, &raw)
    try check()
    if absent(status) { return ([], false, false) }
    if status == .success {
      guard let raw else { return ([], false, false) }
      guard CFGetTypeID(raw) == CFArrayGetTypeID(), let array = raw as? [AnyObject] else {
        throw Refusal.unavailable
      }
      let limited = array.count > limit
      return (
        array.prefix(limit).map { value in
          guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
          return value as! AXUIElement
        },
        false,
        limited
      )
    }
    if status == .apiDisabled { throw AXPermissionDenied() }
    if status == .invalidUIElement { throw Refusal.stale }
    // Bounded recovery for the common AXChildren failure: read the count and
    // values directly when possible, otherwise mark the parent incomplete.
    if status == .failure {
      var count = 0
      let countStatus = AXUIElementGetAttributeValueCount(
        element, "AXChildren" as CFString, &count)
      try check()
      guard countStatus == .success, count >= 0 else { return ([], true, false) }
      let take = min(count, max(0, limit))
      guard take > 0 else { return ([], count > limit, count > limit) }
      var values: CFArray?
      let valueStatus = AXUIElementCopyAttributeValues(
        element, "AXChildren" as CFString, 0, take, &values)
      try check()
      if valueStatus == .success, let values {
        let array = values as [AnyObject]
        guard array.count == take else { return ([], true, false) }
        return (
          array.map { value in
            guard CFGetTypeID(value) == AXUIElementGetTypeID() else { return nil }
            return value as! AXUIElement
          },
          count > take || take < count,
          count > take
        )
      }
    }
    return ([], true, false)
  }

  func readableChildCount(_ element: AXUIElement) throws -> Int? {
    try prepare(element)
    var raw: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(element, "AXChildren" as CFString, &raw)
    try check()
    if absent(status) { return 0 }
    guard status == .success, let raw,
      CFGetTypeID(raw) == CFArrayGetTypeID(), let array = raw as? [AnyObject] else { return nil }
    return array.count
  }

  func actions(_ element: AXUIElement, requireKnown: Bool = false) throws -> [String] {
    try prepare(element)
    var names: CFArray?
    let status = AXUIElementCopyActionNames(element, &names)
    try check()
    if absent(status) || status == .actionUnsupported || (!requireKnown && status == .failure) {
      return []
    }
    guard status == .success else { throw failure(status, "actions") }
    guard let names else { return [] }
    guard let result = names as? [String] else { throw Refusal.unavailable }
    return result
  }

  private func writable(_ element: AXUIElement, _ name: String) throws -> Bool? {
    try prepare(element)
    var result = DarwinBoolean(false)
    let status = AXUIElementIsAttributeSettable(element, name as CFString, &result)
    try check()
    if absent(status) || status == .failure { return nil }
    guard status == .success else { throw failure(status, "writability of \(name)") }
    return result.boolValue
  }

  private func selectedRange(_ raw: CFTypeRef?) -> CFRange? {
    guard let raw, CFGetTypeID(raw) == AXValueGetTypeID() else { return nil }
    var range = CFRange()
    guard AXValueGetValue(unsafeDowncast(raw, to: AXValue.self), .cfRange, &range) else { return nil }
    return range
  }

  private func bounds(position: CFTypeRef?, size: CFTypeRef?) -> CGRect? {
    guard let position, let size,
      CFGetTypeID(position) == AXValueGetTypeID(), CFGetTypeID(size) == AXValueGetTypeID()
    else { return nil }
    var point = CGPoint.zero
    var dimensions = CGSize.zero
    guard AXValueGetValue(unsafeDowncast(position, to: AXValue.self), .cgPoint, &point),
      AXValueGetValue(unsafeDowncast(size, to: AXValue.self), .cgSize, &dimensions),
      point.x.isFinite, point.y.isFinite, dimensions.width.isFinite, dimensions.height.isFinite
    else { return nil }
    return CGRect(origin: point, size: dimensions)
  }

  private func controlValue(_ raw: CFTypeRef?) -> String? {
    guard let raw else { return nil }
    if CFGetTypeID(raw) == CFStringGetTypeID() { return raw as? String }
    if CFGetTypeID(raw) == CFBooleanGetTypeID() {
      return (raw as? NSNumber)?.boolValue == true ? "1" : "0"
    }
    if CFGetTypeID(raw) == CFNumberGetTypeID() { return (raw as? NSNumber)?.stringValue }
    return nil
  }

  private func urlValue(_ raw: CFTypeRef?) -> String? {
    guard let raw else { return nil }
    if CFGetTypeID(raw) == CFURLGetTypeID() { return (raw as? URL)?.absoluteString }
    if CFGetTypeID(raw) == CFStringGetTypeID() { return raw as? String }
    return nil
  }

  func node(_ element: AXUIElement) throws -> AXTextNode {
    let attributes = try metadata(element)
    func observed(_ name: String) throws -> CFTypeRef? {
      if let attributes {
        guard let value = attributes[name] else { throw Refusal.unavailable }
        return try Self.batchValue(value, name: name)
      }
      return try attribute(element, name)
    }
    func boolean(_ name: String) throws -> Bool? {
      if let attributes, let value = attributes[name], CFGetTypeID(value) == CFNumberGetTypeID() {
        return try booleanValue(attribute(element, name), name)
      }
      return try booleanValue(observed(name), name)
    }
    let role = try stringValue(observed("AXRole"), "AXRole") ?? "AXUnknown"
    let subrole = try stringValue(observed("AXSubrole"), "AXSubrole")
    var title = try stringValue(observed("AXTitle"), "AXTitle")
    var description = try stringValue(observed("AXDescription"), "AXDescription")
    var placeholder = try stringValue(observed("AXPlaceholderValue"), "AXPlaceholderValue")
    var help = try stringValue(observed("AXHelp"), "AXHelp")
    var identifier = try stringValue(observed("AXIdentifier"), "AXIdentifier")
    var url = urlValue(try observed("AXURL"))
    var value = controlValue(try observed("AXValue"))
    let actionNames = try actions(element)
    var valueWritable: Bool?
    var selectionWritable: Bool?
    if AXTextNode.valueRoles.contains(role), let writable = try writable(element, "AXValue") {
      valueWritable = writable
    }
    if AXTextNode.textRoles.contains(role), let writable = try writable(element, "AXSelectedTextRange") {
      selectionWritable = writable
    }
    let enabled = try boolean("AXEnabled")
    let selected = try boolean("AXSelected")
    let focused = try boolean("AXFocused")
    let expanded = try boolean("AXExpanded")
    var selectedRange: CFRange?
    var selectedText: String?
    if AXTextNode.textRoles.contains(role) {
      selectedRange = self.selectedRange(try observed("AXSelectedTextRange"))
      selectedText = try stringValue(observed("AXSelectedText"), "AXSelectedText")
    }
    let secure = subrole == kAXSecureTextFieldSubrole
    if secure {
      value = nil
      selectedRange = nil
      selectedText = nil
    }
    // Preserve AGH's privacy boundary: sensitive labels and values are not
    // published to the model, but the node remains in the tree for context.
    func redact(_ text: String?) -> String? {
      guard let text, !PixelControl.sensitive(text) else { return text?.isEmpty == true ? "" : nil }
      return text
    }
    title = redact(title)
    description = redact(description)
    placeholder = redact(placeholder)
    help = redact(help)
    identifier = redact(identifier)
    url = redact(url)
    if let text = value, PixelControl.sensitive(text) { value = nil }
    var node = AXTextNode(
      index: nil, role: role, title: title, value: value, description: description,
      actions: actionNames, enabled: enabled, valueWritable: valueWritable,
      selectionWritable: selectionWritable, selected: selected, selectedRange: selectedRange,
      selectedText: selectedText, subrole: subrole, placeholder: placeholder, help: help,
      identifier: identifier, url: url, focused: focused, expanded: expanded,
      secure: secure)
    node.validateSelection()
    if !node.omitted {
      node.bounds = bounds(position: try observed("AXPosition"), size: try observed("AXSize"))
    }
    return node
  }
}
