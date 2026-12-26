import AppKit
import XCTest

@testable import CUAFeatures

final class AXCatalogTests: XCTestCase {
  func testNumericActionsUseLiveNamesAndReadBackTheOriginalRangeWithoutSettingValue() throws {
    let actions = [kAXIncrementAction, kAXDecrementAction]
    let fields: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e"]
    for role in [kAXSliderRole, kAXIncrementorRole] {
      let catalog = try AXActionCatalog(role: role, actions: actions, attributes: [kAXValueAttribute])
      XCTAssertEqual(catalog.names, actions)
      for (name, delta) in [(kAXIncrementAction, 1.0), (kAXDecrementAction, -1.0)] {
        let request = try signedCall("performAction", fields.merging(["action": name]) { $1 }, names: actions)
        let entry = try request.boundAction(lease: "lab", catalog: catalog)
        let endpoint = delta > 0 ? 4.0 : 0.0
        XCTAssertThrowsError(try AXAdjustment(entry, range: nil))
        XCTAssertThrowsError(try AXAdjustment(entry, range: .toggle(false)))
        XCTAssertThrowsError(try AXAdjustment(entry, range: .range(0, 4, endpoint)))
        XCTAssertThrowsError(try catalog.resolve(name, argument: 1))
        let change = try AXAdjustment(entry, range: .range(0, 4, 2))
        var posted = [String]()
        func run(_ range: AXSetting?, status: AXError = .success, stale: Bool = false) throws -> Bool {
          let receipt = try XCTUnwrap(AXInvocation(request))
          return try AXInvocation.$current.withValue(receipt) {
            try change.execute(beforeSend: { if stale { throw Refusal.stale } }, send: { action in
              posted.append(action)
              return status
            }, read: { range })
          }
        }
        XCTAssertThrowsError(try run(nil, stale: true))
        XCTAssertTrue(posted.isEmpty)
        XCTAssertTrue(try run(.range(0, 4, 2 + delta)))
        XCTAssertEqual(posted, [name])
        for invalid: AXSetting? in [nil, .range(0, 4, 2), .range(0, 4, 2 - delta),
          .range(0, 5, 2 + delta), .range(0, 4, 2 + delta * 4), .range(0, 4, .nan)] {
          XCTAssertFalse(try run(invalid))
        }
        posted = []
        XCTAssertThrowsError(try run(.range(0, 4, 2 + delta), status: .cannotComplete))
        XCTAssertEqual(posted, [name])
      }
    }
  }

  func testZoomRequiresOneLiveInvocationAndAResizeOfTheOriginalWindow() throws {
    let params: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e",
      "action": "AXZoomWindow"]
    let request = try signedCall("performAction", params)
    let catalog = try AXActionCatalog(role: kAXWindowRole, actions: ["AXZoomWindow"])
    let binding = try request.boundAction(lease: "lab", catalog: catalog)
    XCTAssertEqual(try WindowLayout.named(binding, argument: nil), .zoom)
    XCTAssertThrowsError(try request.boundAction(lease: "lab",
      catalog: AXActionCatalog(role: kAXWindowRole, actions: ["AXRaise"])))
    let old = CGSize(width: 300, height: 260)
    let new = CGSize(width: 600, height: 260)
    let invalid = CGSize(width: CGFloat.infinity, height: 1)
    for code: AXError in [.success, .attributeUnsupported, .cannotComplete, .actionUnsupported] {
      for (window, before, after) in [(4, old, new), (7, old, new), (4, old, old),
        (4, .zero, new), (4, old, .zero), (4, invalid, new), (4, old, invalid)] {
        let receipt = try XCTUnwrap(AXInvocation(request))
        var sends = 0
        let expected = window == 4 && before == old && after == new
          && (code == .success || code == .attributeUnsupported)
        try AXInvocation.$current.withValue(receipt) {
          func attempt() throws {
            try AXInvocation.zoom { sends += 1; return code }
            XCTAssertThrowsError(try receipt.payload(["dispatched": true]))
            try AXInvocation.confirmZoom(before: (4, before), after: (window, after))
          }
          if expected {
            XCTAssertNoThrow(try attempt())
            XCTAssertEqual(try receipt.payload(["dispatched": true])["axCode"] as? Int32, code.rawValue)
          } else {
            XCTAssertThrowsError(try attempt())
            XCTAssertThrowsError(try receipt.payload(["dispatched": true]))
            XCTAssertEqual(receipt.failure(Refusal.unconfirmed)?.status, code.rawValue)
          }
          XCTAssertThrowsError(try AXInvocation.zoom { sends += 1; return .success })
          XCTAssertEqual(sends, 1)
        }
      }
    }
    XCTAssertThrowsError(try AXInvocation.zoom { XCTFail("No scoped review"); return .success })
  }

  func testSnapshotWriteDeadlineAndFailureEvidence() throws {
    let params: Object = ["appHandle": "app", "windowId": "w", "snapshotId": "s", "elementId": "e"]
    let call = try signedCall("invoke", params)
    let other = try signedCall("invoke", params)
    var timeouts = [Float]()
    var sends = 0
    let configure: (Float) -> AXError = { timeouts.append($0); return .success }
    try AXInvocation.$current.withValue(AXInvocation(call)) {
      let status = try AXMessaging.send(setTimeout: configure) { sends += 1; return .cannotComplete }
      XCTAssertThrowsError(try AXInvocation.checkSnapshotAction(call, status)) { error in
        let reply = DiagnosticSession.failureFields(error, method: "operate") { call }
        XCTAssertEqual(reply["code"] as? String, "UNKNOWN_OUTCOME")
        XCTAssertEqual(reply["axCode"] as? Int32, AXError.cannotComplete.rawValue)
        XCTAssertNil(DiagnosticSession.failureFields(error, method: "operate") { other }["axCode"])
      }
      XCTAssertThrowsError(try AXInvocation.checkSnapshotAction(call, .apiDisabled)) {
        XCTAssertTrue($0 is AXPermissionDenied)
      }
      XCTAssertNoThrow(try AXInvocation.checkSnapshotAction(call, .success))
    }
    XCTAssertEqual(timeouts, [3, 3])
    XCTAssertEqual(sends, 1)
    try AXMessaging.$deadline.withValue(.now + .seconds(1)) {
      _ = try AXMessaging.send(setTimeout: configure) { .success }
    }
    XCTAssertEqual(timeouts[3], 3)
    XCTAssertTrue(timeouts[2] > 0 && timeouts[2] <= 1)
    XCTAssertThrowsError(try AXMessaging.$deadline.withValue(.now) {
      try AXMessaging.send(setTimeout: configure) { sends += 1; return .success }
    })
    XCTAssertThrowsError(try AXMessaging.send(setTimeout: { _ in .failure }) { sends += 1; return .success })
    XCTAssertEqual(sends, 1)
  }

  func testNativeCallEvidenceStaysWithOneSignedActionAcrossReadbackFailure() throws {
    let params: Object = ["appHandle": "app", "windowId": "w", "snapshotId": "s",
      "elementId": "e", "action": "AXPress"]
    let request = try signedCall("performAction", params)
    let next = try signedCall("performAction", params)
    let setter = try signedCall("performAction", params.merging([
      "action": "AXCheckBox.AXValue.Set", "argument": true,
    ]) { $1 })
    XCTAssertNil(AXInvocation(setter))
    let ordinary = try signedCall("invoke", params.filter { $0.key != "action" })
    let activation = try XCTUnwrap(AXInvocation(ordinary))
    XCTAssertFalse(activation.matches(request))
    XCTAssertNil(try activation.payload(["dispatched": false])["axCode"])
    XCTAssertNil(activation.failure(Refusal.stale))
    XCTAssertFalse(activation.matches(try signedCall("invoke", ordinary.params,
      operation: ordinary.operation, lease: "other")))
    let untouched = try XCTUnwrap(AXInvocation(request))
    XCTAssertNil(untouched.failure(Refusal.stale))
    XCTAssertNil(try untouched.payload(["dispatched": false])["axCode"])
    XCTAssertThrowsError(try untouched.payload(["dispatched": true]))
    try AXInvocation.$current.withValue(untouched) {
      XCTAssertThrowsError(try AXInvocation.zoom { XCTFail("Mismatched action"); return .success })
      try AXInvocation.perform { .success }
      XCTAssertEqual(try untouched.payload(["dispatched": true])["axCode"] as? Int32, 0)
    }

    for status: AXError in [.success, .actionUnsupported, .invalidUIElement, .cannotComplete, .attributeUnsupported] {
      let receipt = try XCTUnwrap(AXInvocation(request))
      var invoked = 0
      try AXInvocation.$current.withValue(receipt) {
        func issue() throws {
          try AXInvocation.perform { invoked += 1; return status }
        }
        if status == .success {
          try issue()
          let payload = try receipt.payload(["dispatched": true])
          XCTAssertEqual(payload["axCode"] as? Int32, status.rawValue)
          XCTAssertEqual(try payload.object("result").keys.sorted(), ["dispatched"])
          XCTAssertThrowsError(try receipt.payload(["dispatched": false]))
        } else {
          XCTAssertThrowsError(try issue())
          XCTAssertThrowsError(try receipt.payload(["dispatched": true]))
        }
        XCTAssertThrowsError(try issue())
        XCTAssertEqual(invoked, 1)
      }
      let problem = try XCTUnwrap(receipt.failure(Refusal.unconfirmed))
      let reply = DiagnosticSession.failureFields(problem, method: "operate") { request }
      XCTAssertEqual(reply["code"] as? String, status == .success ? "READBACK_FAILED" : "UNKNOWN_OUTCOME")
      XCTAssertEqual(reply["axCode"] as? Int32, status.rawValue)
      XCTAssertNil(reply["detail"])
      XCTAssertNil(DiagnosticSession.failureFields(problem, method: "operate") { next }["axCode"])
      XCTAssertNil(DiagnosticSession.failureFields(problem, method: "open") { request }["axCode"])
      let cleanup = try XCTUnwrap(receipt.failure(Refusal.cleanupFailed))
      let stopped = DiagnosticSession.failureFields(cleanup, method: "operate") { request }
      XCTAssertEqual(stopped["code"] as? String, "CLEANUP_FAILED")
      XCTAssertEqual(stopped["axCode"] as? Int32, status.rawValue)
    }
  }

  func testInvokeEvidenceFollowsOneDefaultActionThroughCancellationAndReadback() throws {
    let params: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "private-id"]
    let call = try signedCall("invoke", params)
    let others = try [
      signedCall("invoke", params),
      signedCall("invoke", params, operation: call.operation, lease: "other"),
      signedCall("invoke", params, operation: call.operation, epoch: 2),
      signedCall("invoke", params.merging(["elementId": "other"]) { $1 }, operation: call.operation),
    ]
    for name in [kAXPressAction, kAXPickAction] {
      let command = try XCTUnwrap(AXCommand.activation(role: kAXRadioButtonRole, action: name, value: false))
      let preflight = try XCTUnwrap(AXInvocation(call))
      for other in others { XCTAssertThrowsError(try preflight.select(other, mechanism: name)) }
      XCTAssertThrowsError(try preflight.select(call, mechanism: "AXShowMenu"))
      try preflight.select(call, mechanism: name)
      XCTAssertNil(preflight.failure(CancellationError()))
      XCTAssertThrowsError(try preflight.payload(["dispatched": true]))
      let trace = InputDiagnostic(call, invocation: preflight)
      XCTAssertTrue(trace.summary(error: CancellationError()).contains("dispatched=false"))
      XCTAssertTrue(trace.summary(error: CancellationError()).contains("next=stop"))
      XCTAssertTrue(trace.summary(error: Refusal.stale).contains("dispatched=false"))
      XCTAssertThrowsError(try AXInvocation.$current.withValue(preflight) {
        try AXInvocation.perform(name == kAXPressAction ? kAXPickAction : kAXPressAction) {
          XCTFail("Mechanism changed"); return .success
        }
      })

      for fault in ["none", "lost", "cancel", "stale", "mismatch", "cleanup", "ax"] {
        let receipt = try XCTUnwrap(AXInvocation(call))
        let diagnostic = InputDiagnostic(call, invocation: receipt)
        try receipt.select(call, mechanism: name)
        let status: AXError = fault == "ax" ? .cannotComplete : .success
        var sent = [String]()
        try AXInvocation.$current.withValue(receipt) {
          func send(_ action: String) throws {
            try AXInvocation.perform(action) {
              sent.append(action)
              if fault == "lost" { throw CancellationError() }
              return status
            }
          }
          func run() throws {
            let ok = try command.execute(press: { try send(kAXPressAction) }, pick: { try send(kAXPickAction) },
              write: { _, _ in XCTFail("Unexpected setter") }, readBack: { _ in
                XCTAssertThrowsError(try receipt.payload(["dispatched": true]))
                if fault == "cancel" { throw CancellationError() }
                if fault == "stale" { throw Refusal.stale }
                return fault != "mismatch"
              })
            if !ok { throw Refusal.unconfirmed }
            if fault == "cleanup" { throw Refusal.cleanupFailed }
          }
          if fault == "none" {
            try run()
            let payload = try receipt.payload(["dispatched": true])
            XCTAssertEqual(payload["axCode"] as? Int32, status.rawValue)
            XCTAssertEqual(try payload.object("result").keys.sorted(), ["dispatched"])
          } else {
            XCTAssertThrowsError(try run()) { error in
              guard let failure = receipt.failure(error) else { return XCTFail("Missing AX receipt") }
              XCTAssertEqual(failure.status, fault == "lost" ? nil : status.rawValue)
              let fields = DiagnosticSession.failureFields(failure, method: "operate") { call }
              let code = fault == "cleanup" ? "CLEANUP_FAILED"
                : fault == "ax" || fault == "lost" ? "UNKNOWN_OUTCOME" : "READBACK_FAILED"
              XCTAssertEqual(fields["code"] as? String, code)
              XCTAssertEqual(fields["axCode"] as? Int32, failure.status)
              let line = diagnostic.summary(error: failure)
              XCTAssertEqual(line.contains("dispatched="), fault != "lost")
              if fault != "lost" { XCTAssertTrue(line.contains("dispatched=true")) }
              if ["cancel", "lost", "cleanup"].contains(fault) { XCTAssertTrue(line.contains("next=stop")) }
              if fault == "cleanup" { XCTAssertTrue(line.contains("readback=verified")) }
              if fault == "mismatch" { XCTAssertTrue(line.contains("readback=mismatch")) }
              if fault == "stale" { XCTAssertTrue(line.contains("readback=unconfirmed")) }
              XCTAssertTrue(line.contains("mechanism=\(name)"))
              XCTAssertFalse(line.contains("private-id"))
              for other in others {
                let rejected = DiagnosticSession.failureFields(failure, method: "operate") { other }
                XCTAssertEqual(rejected["code"] as? String, "UNKNOWN_OUTCOME")
                XCTAssertNil(rejected["axCode"])
                let unrelated = InputDiagnostic(other, invocation: receipt).summary(error: failure)
                XCTAssertFalse(unrelated.contains("dispatched="))
                XCTAssertFalse(unrelated.contains("mechanism="))
              }
            }
          }
          XCTAssertThrowsError(try send(name))
          XCTAssertEqual(sent, [name])
        }
      }
    }
  }

  func testLiveNamesAreIndependentOfLegacyRoleAndNeverGrantPermission() throws {
    let names = ["AXPress", "VendorPreview", "AXPick", "AXPress", "VendorPreview", "AXZoomWindow"]
    let catalog = try AXActionCatalog(role: "AXVendorPanel", actions: names + ["AXVendorPanel.AXExpanded.Set"],
      attributes: ["AXExpanded", "AXTitle"], writable: { _ in true })
    XCTAssertThrowsError(try AXCatalog.schema(for: "AXVendorPanel.AXExpanded.Set"))
    XCTAssertThrowsError(try catalog.resolve("AXVendorPanel.AXExpanded.Set", argument: true))
    XCTAssertEqual(catalog.names, ["AXPress", "VendorPreview", "AXPick", "AXZoomWindow"])
    for name in ["AXPress", "AXPick", "AXZoomWindow"] {
      XCTAssertEqual(try catalog.resolve(name).route, .known)
    }
    let preview = try catalog.resolve("VendorPreview")
    XCTAssertEqual(preview.route, .native)
    XCTAssertFalse(preview.canRequest)
    XCTAssertFalse(preview.canExecute)
    XCTAssertThrowsError(try catalog.resolve("VendorPreview", argument: NSNull()))
    XCTAssertThrowsError(try catalog.resolve("vendorpreview"))
    XCTAssertThrowsError(try catalog.resolve("AXRaise"))
    let updated = try AXActionCatalog(role: "AXVendorPanel", actions: ["NewAfterUpgrade"])
    XCTAssertNotEqual(catalog, updated)
    XCTAssertThrowsError(try updated.resolve("VendorPreview"))
    XCTAssertEqual(try updated.resolve("NewAfterUpgrade").route, .native)
    let conflict = try AXActionCatalog(role: "AXVendorPanel", actions: ["NewAfterUpgrade", "newafterupgrade"])
    XCTAssertThrowsError(try conflict.resolve("NewAfterUpgrade"))
    XCTAssertThrowsError(try conflict.resolve("newafterupgrade"))
    let shadow = try AXActionCatalog(role: "AXVendorPanel", actions: ["VendorPreview"],
      attributes: ["vendorPreview"])
    XCTAssertTrue(shadow.names.isEmpty)
  }

  func testRawNamesMatchSignedLookupAndUnicodeCollisionsCannotPickAWinner() throws {
    let limit = "V" + String(repeating: "2", count: 4095)
    let tooLong = limit + "A"
    let names = ["VendorKey", "AXVendorPreviewV4", "VendorDataSet", limit]
    let live = try AXActionCatalog(role: "AXButton", actions: names + [limit, tooLong])
    XCTAssertEqual(live.names.map { Array($0.utf8) }, names.map { Array($0.utf8) })
    for name in names {
      let schema = try signedCall("getActionSchema", ["action": name]).actionSchema()
      XCTAssertEqual(schema["required"] as? [String], [])
      XCTAssertTrue(try schema.object("properties").object("argument").object("not").isEmpty)
      let entry = try live.resolve(name)
      XCTAssertTrue(entry.name.utf8.elementsEqual(name.utf8))
      XCTAssertEqual(entry.route, .native)
      XCTAssertFalse(entry.canRequest)
      XCTAssertFalse(entry.canExecute)
      XCTAssertThrowsError(try live.resolve(name, argument: NSNull()))
    }
    XCTAssertThrowsError(try signedCall("getActionSchema", ["action": tooLong]).actionSchema())
    XCTAssertThrowsError(try AXCatalog.schema(for: tooLong))
    XCTAssertThrowsError(try live.resolve(tooLong))
    for (original, lookalike) in [
      ("VendorKey", "Vendor\u{212A}ey"), ("AXPress", "ＡＸPress"), ("AXPress", "AXPre\u{200B}ss"),
    ] {
      XCTAssertThrowsError(try AXCatalog.schema(for: lookalike))
      for pair in [[original, lookalike], [lookalike, original]] {
        let list = try AXActionCatalog(role: "AXButton", actions: pair + ["VendorPreview"])
        XCTAssertEqual(list.names, ["VendorPreview"])
        XCTAssertThrowsError(try list.resolve(original))
        XCTAssertThrowsError(try list.resolve(lookalike))
      }
    }
  }

  func testInvokePrefersLivePressAndOnlyPicksAnEquivalentSelection() throws {
    let radio = kAXRadioButtonRole
    let press = try XCTUnwrap(AXCommand.read(role: radio, pressed: true, value: false,
      read: { _ in nil }, writable: { _ in false }))
    let pick = try XCTUnwrap(AXCommand.activation(role: radio, action: kAXPickAction, value: false))
    func live(_ names: [String], _ command: AXCommand?, role: String = kAXRadioButtonRole,
      enabled: Bool = true, attributes: [String] = []) throws -> AXActionCatalog {
      try AXActionCatalog(role: role, actions: names, attributes: attributes, enabled: enabled, command: command)
    }
    let both = ["AXPick", "AXPress"]
    for names in [both, Array(both.reversed()), both + ["AXPress"]] {
      XCTAssertEqual(try live(names, press).defaultCommand(), press)
      XCTAssertThrowsError(try live(names, pick).defaultCommand())
    }
    let onlyPick = try live(["AXPick"], pick)
    XCTAssertEqual(try onlyPick.defaultCommand(), pick)
    XCTAssertEqual(onlyPick.names, ["AXPick"])
    XCTAssertFalse(try onlyPick.resolve("AXPick").canExecute)
    XCTAssertThrowsError(try onlyPick.resolve("AXPress"))
    XCTAssertNil(try live([], pick).defaultCommand())
    XCTAssertNil(try live(["axpress", "AXPICK"], pick).defaultCommand())
    XCTAssertNil(try live(["VendorPreview", "AXShowMenu", "AXConfirm"], press).defaultCommand())
    XCTAssertThrowsError(try live(["AXPick"], press).defaultCommand())
    XCTAssertThrowsError(try live(["AXPick"], nil).defaultCommand())
    XCTAssertThrowsError(try live(["AXPress"], nil).defaultCommand())
    XCTAssertThrowsError(try live(both, nil, role: kAXButtonRole).defaultCommand())
    XCTAssertThrowsError(try live(both, press, enabled: false).defaultCommand())
    XCTAssertThrowsError(try live(["AXPick"], pick, enabled: false).defaultCommand())
    // Filtering a colliding Press out of listActions must never authorize Pick.
    for conflict in [try live(both + ["axpress"], pick), try live(both, pick, attributes: ["AXPress"])] {
      XCTAssertEqual(conflict.names, ["AXPick"])
      XCTAssertThrowsError(try conflict.defaultCommand())
    }
    XCTAssertThrowsError(try live(["AXPick", "axpick"], pick).defaultCommand())
    for role in [kAXButtonRole, kAXMenuItemRole, kAXCheckBoxRole, kAXDisclosureTriangleRole, kAXGroupRole] {
      XCTAssertThrowsError(try live(["AXPick"], pick, role: role).defaultCommand(), role)
    }
    let triangle = try XCTUnwrap(AXCommand.read(role: kAXDisclosureTriangleRole, pressed: true,
      value: false, read: { _ in nil }, writable: { _ in false }))
    XCTAssertEqual(try live(both, triangle, role: kAXDisclosureTriangleRole).defaultCommand(), triangle)
    XCTAssertEqual(triangle.name, "expand")
  }

  func testProtectedSpellingsNeverFallThroughToNative() throws {
    let invalid = ["", " AXPress", "axpress", "AXPre\u{0455}s", "ＡＸPress", "AXPre\u{200B}ss",
      "AXCloseButton", "AXSend", "AXDelete", "Submit", "closeWindow", "AXActivate", "SetValue",
      "AXCloseWindow", "Close", "AXMoveWindow", "AXRestoreWindow", "AXInvoke",
      "AXHelp", "AXURL", "AXPlaceholderValue", "AXFullScreenButton", "AXExpand", "AXCollapse",
      "AXIndex", "AXRows", "AXModal", "AXNumberOfCharacters", "AXMenuBar",
      "AXMenuItemCmdChar", "AXMenuItemCmdModifiers",
      "AXValueSet", "axwindowaxpositionset", "AXTextAreaAXSelectedTextRangeSet",
      "AXValue", "AXSelectedTextRange", "AXMinimized", "AXCloseButton.AXPress", "AXSetValue",
      "AXWindow..Set", ".AXSize.Set", "AXWindow.AXSize.set", "AXWindow.AXSize.Set.more",
      "AXWindow.AXMystery.Set", "AXButton.AXPosition.Set", "AXButton.AXValue.Set", "AXPress\n"]
    let catalog = try AXActionCatalog(role: "AXButton", actions: invalid + ["AXShowMenu"])
    XCTAssertEqual(catalog.names, ["AXShowMenu"])
    for name in invalid {
      XCTAssertThrowsError(try AXCatalog.schema(for: name), name)
      XCTAssertThrowsError(try catalog.resolve(name), name)
    }
  }

  func testNativeListingCannotForgeASetterOrLegacyCommand() throws {
    let setter = "AXGroup.AXExpanded.Set"
    let advertised = [setter, "expand", "collapse", "AXValue", "AXPress"]
    let readOnly = try AXActionCatalog(role: "AXGroup", actions: advertised,
      attributes: ["AXExpanded"], writable: { _ in false })
    XCTAssertEqual(readOnly.names, ["AXPress"])
    XCTAssertThrowsError(try readOnly.resolve(setter, argument: true))
    let command = AXCommand.read(role: "AXGroup", pressed: false, value: nil,
      read: { _ in false }, writable: { _ in true })
    let group = try AXActionCatalog(role: "AXGroup", actions: advertised, attributes: ["AXExpanded", "AXExpanded"],
      command: command, writable: { _ in true })
    XCTAssertEqual(try group.resolve("expand").route, .known)
    XCTAssertThrowsError(try group.resolve("collapse"))
    XCTAssertEqual(try group.resolve(setter, argument: true).route, .attribute(role: "AXGroup", name: "AXExpanded"))
    XCTAssertEqual(group.names.filter { $0 == setter }.count, 1)
    for other in ["axexpanded", "ＡＸExpanded"] {
      let conflict = try AXActionCatalog(role: "AXGroup", actions: ["VendorPreview"],
        attributes: ["AXExpanded", other], command: command, writable: { _ in true })
      XCTAssertEqual(conflict.names, ["VendorPreview"])
      XCTAssertThrowsError(try conflict.resolve(setter, argument: true))
      XCTAssertThrowsError(try conflict.resolve("expand"))
    }
    for value: Any? in [nil, NSNull(), 1, "true"] {
      XCTAssertThrowsError(try group.resolve(setter, argument: value))
    }
  }

  func testLiveSetterTypesAndBoundsAreCheckedBeforeResolution() throws {
    let window = try AXActionCatalog(role: "AXWindow", actions: [],
      attributes: ["AXPosition", "AXSize", "AXMinimized", "AXUnknown"], writable: { _ in true })
    XCTAssertEqual(window.names, ["AXWindow.AXPosition.Set", "AXWindow.AXSize.Set", "AXWindow.AXMinimized.Set"])
    let app: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e"]
    let geometry: [(String, Object, WindowLayout)] = [
      ("AXWindow.AXPosition.Set", ["x": -80, "y": 40], .move),
      ("AXWindow.AXSize.Set", ["width": 500, "height": 400], .resize),
    ]
    for (name, pair, expected) in geometry {
      let request = try signedCall("performAction", app.merging(["action": name, "argument": pair]) { $1 },
        names: window.names)
      let member = try request.boundAction(lease: "lab", catalog: window)
      let layout = try XCTUnwrap(WindowLayout.named(member, argument: pair))
      XCTAssertEqual(layout, expected)
      let original = CGRect(x: 0, y: 0, width: 200, height: 100)
      let display = CGRect(x: -500, y: -500, width: 1500, height: 1500)
      let direct = pair.merging(["appHandle": "a", "windowId": "w"]) { $1 }
      XCTAssertEqual(try layout.destination(layout.argument(pair, scoped: false), from: original, display: display),
        try expected.destination(expected.argument(direct), from: original, display: display))
      XCTAssertThrowsError(try layout.argument(direct, scoped: false))
    }
    for value in [true, false] {
      let member = try window.resolve("AXWindow.AXMinimized.Set", argument: value)
      XCTAssertEqual(try WindowLayout.named(member, argument: value), value ? .minimize : .restore)
      XCTAssertThrowsError(try WindowLayout.named(member, argument: 1))
    }
    for (action, first, second) in [("AXWindow.AXPosition.Set", "x", "y"), ("AXWindow.AXSize.Set", "width", "height")] {
      let fields = try AXCatalog.schema(for: action).object("properties").object("argument").object("properties")
      for key in [first, second] {
        let schema = try fields.object(key)
        XCTAssertEqual(schema["type"] as? String, "integer")
        let lower = try XCTUnwrap(schema["minimum"] as? Int)
        let upper = try XCTUnwrap(schema["maximum"] as? Int)
        let other = key == first ? second : first
        XCTAssertNoThrow(try window.resolve(action, argument: [key: lower, other: upper]))
        XCTAssertThrowsError(try window.resolve(action, argument: [key: lower - 1, other: upper]))
        XCTAssertThrowsError(try window.resolve(action, argument: [key: upper + 1, other: lower]))
      }
    }
    XCTAssertNoThrow(try window.resolve("AXWindow.AXPosition.Set", argument: ["x": -65535, "y": 0]))
    XCTAssertThrowsError(try window.resolve("AXWindow.AXPosition.Set", argument: ["x": 65536, "y": 0]))
    XCTAssertThrowsError(try window.resolve("AXWindow.AXPosition.Set", argument: ["x": 1, "y": false]))
    XCTAssertThrowsError(try window.resolve("AXWindow.AXPosition.Set", argument: ["x": 1, "y": 2, "windowId": "w"]))
    XCTAssertNoThrow(try window.resolve("AXWindow.AXSize.Set", argument: ["width": 1, "height": 65535]))
    for invalid: Object in [["width": true, "height": 1], ["width": 3.1, "height": 5],
      ["width": 1, "height": 0], ["width": 65536, "height": 5], ["width": 1, "height": 1, "x": 1]] {
      XCTAssertThrowsError(try window.resolve("AXWindow.AXSize.Set", argument: invalid))
    }
    let slider = try AXActionCatalog(role: "AXSlider", actions: [], attributes: ["AXValue"],
      setting: .range(-1, 3, 0), writable: { _ in true })
    XCTAssertNoThrow(try slider.resolve("AXSlider.AXValue.Set", argument: 1.25))
    for invalid: Any in [true, "1", Double.infinity, -2, 4] {
      XCTAssertThrowsError(try slider.resolve("AXSlider.AXValue.Set", argument: invalid))
    }
    let text = try AXActionCatalog(role: "AXTextArea", actions: [], attributes: ["AXValue", "AXSelectedTextRange"],
      text: "A😀B", writable: { _ in true })
    XCTAssertThrowsError(try text.resolve("AXTextArea.AXValue.Set", argument: 1))
    let selection = "AXTextArea.AXSelectedTextRange.Set"
    XCTAssertNoThrow(try text.resolve(selection, argument: ["location": 1, "length": 2]))
    for invalid in [["location": 1, "length": 1], ["location": -1, "length": 0], ["location": 4, "length": 1]] {
      XCTAssertThrowsError(try text.resolve(selection, argument: invalid))
    }
  }

  func testAdmissionIsSeparateFromMembershipAndCannotEnableDisabledTargets() throws {
    let ask = try AXActionCatalog(role: "AXButton", actions: ["AXPreviewPanelV2"],
      admission: { _, _ in .requiresApproval })
    let entry = try ask.resolve("AXPreviewPanelV2")
    XCTAssertTrue(entry.canRequest)
    XCTAssertFalse(entry.canExecute)
    let disabled = try AXActionCatalog(role: "AXButton", actions: ["AXPreviewPanelV2"], enabled: false,
      admission: { _, _ in .approved })
    XCTAssertEqual(disabled.names, ask.names)
    XCTAssertNotEqual(disabled, ask)
    XCTAssertEqual(disabled.entries.first?.canRequest, false)
    XCTAssertThrowsError(try disabled.resolve("AXPreviewPanelV2"))

    let request = try signedCall("performAction", ["appHandle": "app", "windowId": "w",
      "snapshotId": "s", "elementId": "e", "action": entry.name])
    let receipt = try XCTUnwrap(AXInvocation(request))
    XCTAssertThrowsError(try receipt.payload(["dispatched": true]))
    XCTAssertNil(receipt.failure(Refusal.forbidden))
  }

  func testScopedNativeActionBindsOneAttemptToTheLiveTargetAndVerifiedEffect() throws {
    let fields: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e"]
    for name in ["VendorPreview", "NewAfterUpgrade", "AXPress", "AXZoomWindow"] {
      let params = fields.merging(["action": name]) { $1 }
      let names = [name, "AXPick"]
      let call = try signedCall("performAction", params, names: names)
      let other = try signedCall("performAction", params, names: names)
      let catalog = try AXActionCatalog(role: "AXButton", actions: names)
      let changed = try AXActionCatalog(role: "AXButton", actions: [name])
      let disabled = try AXActionCatalog(role: "AXButton", actions: names, enabled: false)
      let binding = try XCTUnwrap(AXInvocation.Binding(call))
      func scope(_ version: UInt8 = 2, effect: UInt8 = 1) -> AXNativeAction.Scope {
        .init(binding: binding, installation: Data([1]), version: Data([version]),
          pid: 42, launched: 7, allowedEffect: Data([effect]))
      }
      let native = name == "VendorPreview" || name == "NewAfterUpgrade"
      let cases = ["approved", "revoked", "upgrade", "rollback", "changedEffect", "restarted",
        "cancelled", "newList", "disabled", "wrongLease", "otherCall", "noEffect", "error"]
      for condition in native ? cases : ["approved"] {
        let receipt = try XCTUnwrap(AXInvocation(call))
        if condition == "approved" {
          XCTAssertThrowsError(try AXNativeAction(invocation: receipt, scope: scope(), expires: .now,
            current: { scope() }, readBack: { true }))
        }
        let approval = try AXNativeAction(invocation: receipt, scope: scope(), expires: .now + .seconds(2),
          current: {
            switch condition {
            case "revoked": return nil
            case "upgrade": return scope(3)
            case "rollback": return scope(1)
            case "changedEffect": return scope(effect: 2)
            default: return scope()
            }
          }, readBack: { condition != "noEffect" })
        var sent = [String]()
        func attempt() throws -> Bool {
          try approval.execute(condition == "otherCall" ? other : call,
            lease: condition == "wrongLease" ? "other" : "lab",
            pid: 42, launched: condition == "restarted" ? 8 : 7,
            catalog: { condition == "disabled" ? disabled : condition == "newList" ? changed : catalog },
            beforeSend: { if condition == "cancelled" { throw CancellationError() } },
            send: { sent.append($0); return condition == "error" ? .actionUnsupported : .success })
        }
        try AXInvocation.$current.withValue(receipt) {
          if native && condition == "approved" {
            XCTAssertTrue(try attempt())
            XCTAssertEqual(try receipt.payload(["dispatched": true])["axCode"] as? Int32, 0)
          } else {
            XCTAssertThrowsError(try attempt(), condition)
            if native && (condition == "error" || condition == "noEffect") {
              let failure = try XCTUnwrap(receipt.failure(Refusal.unconfirmed))
              XCTAssertEqual(failure.status, condition == "error" ? AXError.actionUnsupported.rawValue : 0)
              XCTAssertEqual(failure.code, condition == "error" ? "UNKNOWN_OUTCOME" : "READBACK_FAILED")
            } else {
              XCTAssertNil(receipt.failure(Refusal.stale))
            }
          }
          XCTAssertThrowsError(try attempt())
          let dispatched = native && ["approved", "error", "noEffect"].contains(condition)
          XCTAssertEqual(sent, dispatched ? [name] : [], condition)
        }
      }
    }
  }

  func testSignedTextSetterRequiresTheSameEditPurposeAsSetValue() throws {
    let field: Object = ["appHandle": "a", "windowId": "w", "snapshotId": "s", "elementId": "e"]
    for role in [kAXTextAreaRole, kAXTextFieldRole] {
      let name = "\(role).AXValue.Set"
      let body = "文 e\u{301} 🪷"
      let live = try AXActionCatalog(role: role, actions: [], attributes: [kAXValueAttribute],
        text: "", writable: { _ in true })
      let named = try signedCall("performAction", field.merging(["action": name, "argument": body]) { $1 })
      let direct = try signedCall("setValue", field.merging(["value": body]) { $1 })
      let binding = try named.boundAction(lease: "lab", catalog: live)
      for op in [direct, named] {
        let entry = op.kind == .performAction ? binding : nil
        let text = try XCTUnwrap(op.replacementText(entry, role: role, expected: "", edit: "setValue", caret: 0))
        XCTAssertEqual(Array(text.utf16), Array(body.utf16))
        for (prior, edit) in [("draft", "setValue"), ("", "typeText"), ("", nil)] {
          XCTAssertThrowsError(try op.replacementText(entry, role: role, expected: prior, edit: edit, caret: 0))
        }
      }
      XCTAssertThrowsError(try named.replacementText(nil, role: role, expected: "", edit: "setValue", caret: 0))
      XCTAssertThrowsError(try named.replacementText(binding, role: kAXButtonRole,
        expected: "", edit: "setValue", caret: 0))
      let readOnly = try AXActionCatalog(role: role, actions: [], attributes: [kAXValueAttribute], text: "")
      XCTAssertThrowsError(try named.boundAction(lease: "lab", catalog: readOnly))
    }
  }

  func testProbeFailuresNeverBecomeEmptyOrPartialLists() throws {
    XCTAssertTrue(try AXActionCatalog(role: "AXButton", actions: []).names.isEmpty)
    XCTAssertEqual(try AXActionCatalog.strings(.success, [] as CFArray), [])
    XCTAssertThrowsError(try AXActionCatalog.strings(.success, nil))
    XCTAssertThrowsError(try AXActionCatalog.strings(.success, ["AXPress", 1] as CFArray))
    XCTAssertThrowsError(try AXActionCatalog.strings(.cannotComplete, nil))
    XCTAssertThrowsError(try AXActionCatalog.strings(.apiDisabled, nil)) { XCTAssertTrue($0 is AXPermissionDenied) }
    XCTAssertThrowsError(try AXActionCatalog(role: "AXWindow", actions: ["AXRaise"], attributes: ["AXSize"],
      writable: { _ in throw Refusal.unavailable }))
  }
}
