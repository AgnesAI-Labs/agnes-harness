import Foundation

// Cross-field invariants are checked against the signed request before a
// reply leaves the worker. A failed write check must never imply not_sent.
extension MethodCall {
  func validateReply(_ value: Any) throws {
    switch kind {
    case .listWindows:
      try uniqueWindows(value)
    case .getState:
      guard let row = value as? Object, row["appHandle"] as? String == params["appHandle"] as? String
      else { throw Refusal.stale }
      if let window = params["windowId"] as? String {
        try demand(row["windowId"] as? String == window)
      } else {
        try demand(row["windowId"] is NSNull)
      }
      if params["cursor"] != nil || row["nextCursor"] != nil {
        try demand(try flag(row["truncated"]))
      }
      try uniqueWindows(row["windows"])
    case .wait:
      guard let row = value as? Object else { throw Refusal.unavailable }
      try row.fields(["matched", "timedOut", "changed"], ["observationId", "snapshotId", "delta"])
      let timeout = try flag(row["timedOut"])
      let changed = try flag(row["changed"])
      try demand(try flag(row["matched"]) != timeout && !(timeout && changed))
      guard row["delta"] != nil else { return }
      try demand((params["condition"] as? String ?? "tree") == "tree")
      let delta = try row.object("delta")
      try delta.fields(["added", "removed", "updated", "reordered", "partial"])
      let added = try delta.number("added"), removed = try delta.number("removed")
      guard let updates = delta["updated"] as? [String], updates.count <= TreeDelta.limit,
        added <= TreeDelta.limit, removed <= TreeDelta.limit, !updates.contains("")
      else { throw Refusal.unavailable }
      let reordered = try flag(delta["reordered"])
      let structural = added > 0 || removed > 0 || reordered
      let partial = try flag(delta["partial"])
      try demand(!partial || !structural)
      try demand(changed || (!structural && updates.isEmpty))
    case .mouseMove:
      guard let row = value as? Object,
        (try? row.fields(["dispatched", "hoverRoute", "systemPointerMoved"], ["foregroundChanged"])) != nil,
        let sent = try? flag(row["dispatched"]), let moved = try? flag(row["systemPointerMoved"]),
        let route = row["hoverRoute"] as? String,
        ["accessibility", "window-message", "system-pointer"].contains(route),
        !semanticHover || route == "accessibility",
        (route == "system-pointer") == (params["useSystemInput"] as? Bool == true),
        !moved || (sent && route == "system-pointer")
      else { throw Refusal.unconfirmed }
    case .scroll:
      guard let row = value as? Object, (try? row.fields(["dispatched"], ["foregroundChanged"])) != nil,
        (try? flag(row["dispatched"])) != nil else { throw Refusal.unconfirmed }
    case .show, .moveWindow, .resizeWindow, .minimizeWindow, .restoreWindow, .closeWindow:
      guard let window = params["windowId"] as? String else { return }
      guard let row = value as? Object, row["windowId"] as? String == window else { throw Refusal.unconfirmed }
    default: break
    }
  }

  private func flag(_ value: Any?) throws -> Bool {
    guard let flag = value as? NSNumber, CFGetTypeID(flag) == CFBooleanGetTypeID()
    else { throw Refusal.unavailable }
    return flag.boolValue
  }

  private func uniqueWindows(_ value: Any?) throws {
    guard let rows = value as? [Object] else { throw Refusal.unavailable }
    var ids = Set<String>()
    for row in rows {
      guard let id = row["windowId"] as? String, !id.isEmpty, ids.insert(id).inserted else { throw Refusal.stale }
    }
  }
}
