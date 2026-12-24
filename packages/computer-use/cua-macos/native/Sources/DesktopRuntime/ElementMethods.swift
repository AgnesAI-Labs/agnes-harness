import AppKit

extension MethodCall {
  // An incomplete tree can prove either an explicit element or the focused
  // AX insertion point. It cannot authorize a generic keyboard or paste route.
  func targetsPartialElement(_ id: String, focused: Bool, axInsertion: Bool) -> Bool {
    switch kind {
    case .typeText: return focused && axInsertion
    case .invoke, .performAction, .click, .setValue, .selectText:
      return params["elementId"] as? String == id
    default: return false
    }
  }
}

extension Desktop {
  func apply(_ input: InputDispatch, element el: ElementState, shortcut: Shortcut?,
    approvalClick: Bool) throws {
    let obs = input.observation
    let method = input.call.kind
    let p = input.call.params
    let action = input.call.operation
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
      try obs.checkTreePath(el)
      try el.validate(editing: el.text != nil)
      try input.beforeSend()
    }
    // Resolve the receiver and arguments before entering the dispatch fence.
    // Once a mechanism was selected, a failed send is never retried by another.
    let perform: () throws -> Bool
    switch method {
    case .performAction, .invoke, .click:
      guard let command = el.catalog.command, p["argument"] == nil,
        method == .performAction
          ? p["action"] as? String == command.name : command.mechanism == kAXPressAction
      else { throw Refusal.forbidden }
      perform = { try el.executeCommand(command, beforeSend: verify) }
    case .setValue:
      if let text = p["value"] as? String, el.text != nil {
        guard let expected = el.value, el.text?.edit == "setValue" else { throw Refusal.forbidden }
        perform = {
          try el.control.replace(expected: expected, newValue: text, beforeSend: verify)
          return true
        }
      } else {
        perform = { try el.setScalar(p, beforeSend: verify) }
      }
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
        perform = { try requireDelivery(device.paste(text, into: el, action: action, validate: verify)) }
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
      let device = input.plan(shortcut.mechanism, keyboard: keyboard)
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
