import AppKit

extension MethodCall {
  func replacementText(_ binding: AXActionCatalog.Entry?, role: String, expected: String?,
    edit: String?, caret: Int?
  ) throws -> String? {
    let value: Any?
    switch kind {
    case .setValue:
      guard role == kAXTextFieldRole || role == kAXTextAreaRole else { return nil }
      value = params["value"]
    case .performAction:
      guard let binding, TextWrite.matches(binding.name, try params.string("action"))
      else { throw Refusal.stale }
      guard case .attribute(let owner, kAXValueAttribute) = binding.route,
        owner == kAXTextFieldRole || owner == kAXTextAreaRole else { return nil }
      guard owner == role else { throw Refusal.stale }
      value = params["argument"]
    default: return nil
    }
    guard let text = value as? String else { throw Refusal.invalidRequest }
    guard expected == "", edit == "setValue" else { throw Refusal.forbidden }
    try TextWrite.validateContent(text, action: "setValue", role: role, caret: caret)
    return text
  }

  // Only invoke may choose a default. A named action may share the
  // executor, but must independently prove exact membership and effect.
  func activation(in catalog: AXActionCatalog, lease: String) throws -> AXCommand? {
    if kind == .invoke { return try catalog.defaultCommand() }
    let binding = try boundAction(lease: lease, catalog: catalog)
    guard binding.name == kAXPressAction || binding.name == kAXPickAction else { return nil }
    guard let command = try catalog.defaultCommand(), command.mechanism == binding.name
    else { throw Refusal.forbidden }
    return command
  }

  // The signature covers the exact request, rule revision, operation and lease.
  // A successful schema lookup or a remembered list is never an execution grant.
  func boundAction(lease: String, catalog: AXActionCatalog) throws -> AXActionCatalog.Entry {
    guard kind == .performAction, !sample, let actionRef, schemaRevision != nil,
      try Self.actionReference(lease: lease, params: params, names: catalog.names) == actionRef
    else { throw Refusal.stale }
    return try catalog.resolve(params.string("action"), argument: params["argument"])
  }

  // An incomplete tree can prove either an explicit element or the focused
  // AX insertion point. It cannot authorize a generic keyboard or paste route.
  func targetsPartialElement(_ id: String, focused: Bool, axInsertion: Bool) -> Bool {
    switch kind {
    case .typeText: return focused && axInsertion
    case .click:
      // Only the ordinary one-click AX branch reaches this verifier.
      return params["elementId"] as? String == id && params["holdMs"] == nil
        && (params["mouseButton"] as? String ?? "left") == "left"
        && (params["clickCount"] as? Int ?? 1) == 1
        && (params["modifiers"] as? [String] ?? []).isEmpty
    case .invoke, .performAction, .setValue, .selectText:
      return params["elementId"] as? String == id
    default: return false
    }
  }
}

extension Desktop {
  func apply(_ input: InputDispatch, element el: ElementState, shortcut: Shortcut?, activation: AXCommand?,
    approvalClick: Bool, admission: WindowAdmission?, nativeApproval: AXNativeAction? = nil) throws {
    let obs = input.observation
    let method = input.call.kind
    let p = input.call.params
    let action = input.call.operation
    let binding = try method == .performAction
      ? input.call.boundAction(lease: input.lease, catalog: AXCatalog.live(el)) : nil
    let replacement = try input.call.replacementText(binding, role: el.control.role,
      expected: el.value, edit: el.text?.edit, caret: el.text?.caret)
    let pathBudget = AXReadBudget(recoveryCalls: obs.limit, deadline: min(obs.expires, input.deadline),
      check: input.check)
    let verify = {
      if obs.requiresCreatedEditor {
        guard self.needsCreatedEditor, [.typeText, .setValue, .paste].contains(method),
          let editor = obs.editor, editor.matches(el, obs.revision),
          editor.current(input.activity, approvalClick: approvalClick)
        else { throw Refusal.forbidden }
      } else {
        try demand(obs.permitsElement(el))
        if !obs.complete {
          guard input.call.targetsPartialElement(
            el.id, focused: obs.context.focus == el.control.node && obs.context.window == obs.window.window.ax,
            axInsertion: el.text?.purpose == "typeText" && el.text?.unicodeOnly == false && el.insertionPoint != nil)
          else { throw Refusal.forbidden }
          try obs.requireDelivered(el.id)
        }
      }
      try obs.checkTreePath(el, budget: pathBudget)
      try el.validate(editing: el.text != nil)
      if let activation {
        guard try input.call.activation(in: AXCatalog.live(el), lease: input.lease) == activation
        else { throw Refusal.stale }
      } else if let binding {
        guard try input.call.boundAction(lease: input.lease, catalog: AXCatalog.live(el)) == binding
        else { throw Refusal.stale }
      }
      try input.beforeSend()
    }
    // Resolve the receiver and arguments before entering the dispatch fence.
    // Once a mechanism was selected, a failed send is never retried by another.
    let perform: () throws -> Bool
    switch method {
    case .performAction where replacement != nil, .setValue:
      if let text = replacement, let expected = el.value {
        perform = {
          try el.control.replace(expected: expected, newValue: text, beforeSend: verify)
          return true
        }
      } else {
        perform = { try el.setScalar(p, beforeSend: verify) }
      }
    case .performAction:
      guard let binding else { throw Refusal.forbidden }
      if let layout = try WindowLayout.named(binding, argument: p["argument"]) {
        let named = try NamedLayout(layout, input: input, element: el, verify: verify)
        let result = try operateWindow(input.call, lease: input.lease, deadline: input.deadline,
          admission: admission, showReview: nil, named: named, check: input.check)
        guard result["dispatched"] as? Bool == true else { throw Refusal.unconfirmed }
        return
      }
      switch binding.route {
      case .native:
        // Ordinary app grants, local confirmations and diagnostic samples
        // cannot supply a scoped native approval.
        guard let nativeApproval else { throw Refusal.forbidden }
        let owner = el.control.window.owner
        perform = {
          try nativeApproval.execute(input.call, lease: input.lease, pid: owner.pid,
            launched: owner.launched, catalog: { try AXCatalog.live(el) }, beforeSend: verify,
            send: { AXUIElementPerformAction(el.control.node, $0 as CFString) })
        }
      case .known where binding.name == kAXIncrementAction || binding.name == kAXDecrementAction:
        let change = try AXAdjustment(binding, range: el.catalog.adjustmentRange)
        perform = { try el.adjust(change, beforeSend: verify) }
      case .known:
        guard let command = activation ?? el.catalog.command,
          binding.name == command.name || binding.name == activation?.mechanism
        else { throw Refusal.forbidden }
        perform = { try el.executeCommand(command, beforeSend: verify) }
      case .attribute(_, kAXValueAttribute):
        // Remaining AXValue actions are typed numeric or boolean settings.
        guard let value = p["argument"], !(value is String), el.catalog.setting != nil
        else { throw Refusal.forbidden }
        perform = { try el.setScalar(["value": value], beforeSend: verify) }
      case .attribute(_, kAXExpandedAttribute):
        guard let command = el.catalog.command, command.attribute == kAXExpandedAttribute,
          let expanded = p["argument"] as? Bool, expanded != command.before else { throw Refusal.forbidden }
        perform = { try el.executeCommand(command, beforeSend: verify) }
      case .attribute(_, kAXSelectedTextRangeAttribute):
        guard let expected = el.value, el.selectable else { throw Refusal.forbidden }
        let fields = try p.object("argument")
        let raw = try CFRange(location: fields.number("location"), length: fields.number("length"))
        let range = try TextWrite.range(raw, in: expected)
        perform = {
          try el.control.select(expected: expected, range: range, beforeSend: verify)
          return true
        }
      default:
        throw Refusal.forbidden
      }
    case .invoke:
      guard let activation else { throw Refusal.forbidden }
      try AXInvocation.current?.select(input.call, mechanism: activation.mechanism)
      perform = { try el.executeCommand(activation, beforeReadback: input.check, beforeSend: verify) }
    case .click:
      guard let command = el.catalog.command, command.mechanism == kAXPressAction
      else { throw Refusal.forbidden }
      perform = { try el.executeCommand(command, beforeSend: verify) }
    case .selectText:
      guard let expected = el.value, el.selectable else { throw Refusal.forbidden }
      let range = try TextWrite.selection(p, in: expected)
      perform = {
        try el.control.select(expected: expected, range: range, beforeSend: verify)
        return true
      }
    case .typeText, .paste:
      guard let text = p["text"] as? String, let expected = el.value,
        let caret = el.insertionPoint else { throw Refusal.forbidden }
      if method == .paste {
        try demand(clipboard && (p["format"] as? String ?? "text") == "text")
        let device = input.plan("NSPasteboard")
        perform = {
          try requireDelivery(device.paste(text, into: el, action: action,
            menu: input.call.menuPaste, validate: verify))
        }
      } else if el.text?.unicodeOnly == true {
        try obs.checkUnicodeTarget(el)
        let device = try input.plan("CGEventToPid", keyboard: KeyboardPlan(nil, el, obs))
        perform = {
          try requireDelivery(device.sendUnicode(
            text, into: el, action: action, activity: input.activity, beforeSend: verify))
        }
      } else {
        try KeyboardPlan.checkAXInsertion(el, obs)
        perform = {
          try el.control.insert(expected: expected, at: caret, text: text, beforeSend: verify)
          return true
        }
      }
    case .pressKey:
      guard let shortcut, directedKeys, shortcut.traversesFocus || el.selectable
      else { throw Refusal.forbidden }
      let keyboard = try KeyboardPlan(shortcut, el, obs)
      let directed = keyboard.stroke != nil && el.control.window.keyboardTransport != nil
      let device = input.plan(directed ? "SLEventPostToPid" : shortcut.mechanism, keyboard: keyboard)
      if shortcut == .selectAll, let expected = el.value {
        perform = {
          try el.control.select(expected: expected, text: expected, mode: .text, beforeSend: verify)
          return true
        }
      } else if shortcut.navigatesDocument {
        perform = {
          try requireDelivery(keyboard.navigate(
            el, plan: device, action: action, activity: input.activity, beforeSend: verify))
        }
      } else {
        perform = {
          try requireDelivery(keyboard.send(
            el, plan: device, action: action, activity: input.activity, beforeSend: verify))
        }
      }
    default: throw Refusal.forbidden
    }
    try input.send {
      try verify()
      return try perform()
    }
  }
}
