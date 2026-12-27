import AppKit
import ApplicationServices
import Foundation
import MacPrivateAPI

struct ElementSnapshot {
  let id: String
  let windowID: String?
  let elements: [String: AXUIElement]
  let created: ContinuousClock.Instant
}

extension Desktop {
  func recordElementSnapshot(windowID: String?, elements: [String: AXUIElement], id: String? = nil) -> String {
    let scope = windowID ?? ""
    if let prior = elementSnapshotScopes[scope] { elementSnapshots.removeValue(forKey: prior) }
    let next = id ?? "\(namespace):snapshot:\(elementSnapshotSequence + 1)"
    elementSnapshotSequence += 1
    let snapshot = ElementSnapshot(id: next, windowID: windowID, elements: elements, created: .now)
    elementSnapshots[next] = snapshot
    elementSnapshotScopes[scope] = next
    if elementSnapshots.count > 32, let oldest = elementSnapshots.values.min(by: { $0.created < $1.created }) {
      elementSnapshots.removeValue(forKey: oldest.id)
      for (scope, value) in elementSnapshotScopes where value == oldest.id { elementSnapshotScopes.removeValue(forKey: scope) }
    }
    return next
  }

  func elementSnapshot(_ id: String) -> ElementSnapshot? { elementSnapshots[id] }

  func pruneElementSnapshots(liveWindows: Set<String>) {
    for (id, snapshot) in elementSnapshots {
      if let window = snapshot.windowID, !liveWindows.contains(window) {
        elementSnapshots.removeValue(forKey: id)
        for (scope, value) in elementSnapshotScopes where value == id { elementSnapshotScopes.removeValue(forKey: scope) }
      }
    }
  }

  func focusedWindowIDValue(pid: pid_t = 0) -> Any {
    let server = WindowServerAPI()
    let app = AXUIElementCreateApplication(pid == 0 ? process.pid : pid)
    guard let focused = app.read(kAXFocusedWindowAttribute),
      CFGetTypeID(focused) == AXUIElementGetTypeID(),
      let id = server.windowID(focused as! AXUIElement, accepted: nativeAcceptance)
    else { return NSNull() }
    return String(id)
  }

  // Project an application or window into AX text and retain its decimal
  // element references for subsequent semantic actions.
  func projectStateText(
    requestedWindow: String?, includeMenus: Bool, details: Bool,
    maxElements: Int, maxDepth: Int, check: @escaping () throws -> Void
  ) throws -> (tree: String, indexed: [String: AXUIElement], truncated: Bool, unreadable: Bool, focused: String?) {
    let reader = AXNodeReader(check: check)
    let pid = process.pid
    let server = WindowServerAPI()
    let app = AXUIElementCreateApplication(pid)
    let appChildren = try reader.children(app, limit: maxElements)
    var roots = [AXUIElement?](appChildren.entries)
    var seen = Set<AXUIElement>()
    func appendUnique(_ element: AXUIElement) {
      if seen.insert(element).inserted { roots.append(element) }
    }
    for element in appChildren.entries.compactMap({ $0 }) { seen.insert(element) }
    if let raw = try? reader.attribute(app, "AXWindows"), let values = raw as? [AnyObject] {
      for value in values where CFGetTypeID(value) == AXUIElementGetTypeID() {
        appendUnique(value as! AXUIElement)
      }
    }
    if let raw = try? reader.attribute(app, "AXFocusedWindow"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
      appendUnique(raw as! AXUIElement)
    }
    if let raw = try? reader.attribute(app, "AXMenuBar"), CFGetTypeID(raw) == AXUIElementGetTypeID() {
      appendUnique(raw as! AXUIElement)
    }
    let focusedRaw = try? reader.attribute(app, "AXFocusedWindow")
    let focusedID: String? = {
      guard let focusedRaw, CFGetTypeID(focusedRaw) == AXUIElementGetTypeID(),
        let id = server.windowID(focusedRaw as! AXUIElement, accepted: nativeAcceptance) else { return nil }
      return String(id)
    }()
    var requestedMatches = [AXUIElement]()
    var nonWindows = [AXUIElement]()
    if let requestedWindow {
      let wanted = CGWindowID(requestedWindow)
      for root in roots.compactMap({ $0 }) {
        if let role = try? reader.attribute(root, "AXRole") as? String,
          role == "AXWindow" || role == "AXSheet"
        {
          if let wanted, server.windowID(root, accepted: nativeAcceptance) == wanted {
            requestedMatches.append(root)
          }
        } else {
          nonWindows.append(root)
        }
      }
      if requestedMatches.isEmpty {
        // Accessibility has no root for this window (AX-less apps, another
        // Space or a transient omission). Return an empty window tree rather
        // than the unrelated application roots or a generic UNAVAILABLE.
        return ("", [:], false, true, nil)
      } else {
        let dialog = requestedMatches.contains { root in
          let role = (try? reader.attribute(root, "AXRole") as? String) ?? ""
          let subrole = (try? reader.attribute(root, "AXSubrole") as? String) ?? ""
          let identifier = (try? reader.attribute(root, "AXIdentifier") as? String) ?? ""
          return role == "AXSheet" || ["AXDialog", "AXSystemDialog", "AXSheet"].contains(subrole)
            || ["open-panel", "save-panel"].contains(identifier)
        }
        let menu = try? reader.attribute(app, "AXMenuBar")
        let menuNode: AXUIElement? = {
          guard let menu, CFGetTypeID(menu) == AXUIElementGetTypeID() else { return nil }
          return menu as! AXUIElement
        }()
        roots = requestedMatches.map(Optional.some)
          + nonWindows.filter { root in
            if !dialog { return true }
            guard let menuNode else { return true }
            return !CFEqual(root, menuNode)
          }.map(Optional.some)
      }
    }
    var visited = [CFHashCode: [AXUIElement]]()
    var pending: [(AXUIElement?, Int, Int)] = roots.reversed().map { ($0, 0, 0) }
    var lines = ["AX scope=\(requestedWindow == nil ? "application" : "window") offsets=UTF-16\(details ? " bounds=global-points" : "")"]
    if appChildren.incomplete { lines.append(AXTextFormatter.incompleteDiscovery) }
    var indexed = [String: AXUIElement]()
    var count = 0
    var elementLimitReached = appChildren.limited
    var depthLimitReached = false
    var menusCollapsed = false
    var hasUnreadable = appChildren.incomplete
    while let (entry, level, depth) = pending.popLast() {
      try check()
      if let element = entry {
        let hash = CFHash(element)
        if visited[hash, default: []].contains(where: { CFEqual($0, element) }) { continue }
        guard count < maxElements else { elementLimitReached = true; break }
        guard depth <= maxDepth else { depthLimitReached = true; continue }
        count += 1
        visited[hash, default: []].append(element)
        let node: AXTextNode
        do {
          node = try reader.node(element)
        } catch is AXPermissionDenied { throw AXPermissionDenied() }
        catch {
          hasUnreadable = true
          lines.append(AXTextFormatter.unreadableChildLine(level: level, positioned: true))
          continue
        }
        let transparent = node.transparent
        let omitted = node.omitted
        if !omitted {
          var shown = node
          if shown.addressable {
            shown.index = indexed.count
            indexed[String(indexed.count)] = element
          }
          lines.append(AXTextFormatter.line(shown, level: level, details: details))
          if shown.role == "AXMenuBarItem" && !includeMenus {
            menusCollapsed = true
            continue
          }
        }
        let childLevel = transparent ? level : level + 1
        let list: (entries: [AXUIElement?], incomplete: Bool, limited: Bool)
        do {
          list = try reader.children(element, limit: maxElements)
        } catch is AXPermissionDenied { throw AXPermissionDenied() }
        catch {
          hasUnreadable = true
          lines.append(AXTextFormatter.unreadableChildLine(level: childLevel, positioned: false))
          continue
        }
        if list.incomplete {
          hasUnreadable = true
          lines.append(AXTextFormatter.unreadableChildLine(level: childLevel, positioned: false))
        }
        if list.limited { elementLimitReached = true }
        for child in list.entries.reversed() {
          pending.append((child, childLevel, depth + 1))
        }
      } else {
        hasUnreadable = true
        lines.append(AXTextFormatter.unreadableChildLine(level: level, positioned: true))
      }
    }
    if menusCollapsed { lines.append("Menu contents omitted; request includeMenus=true to expand.") }
    if elementLimitReached || depthLimitReached {
      lines.append(AXTextFormatter.truncation(
        maxElements: elementLimitReached ? maxElements : nil,
        maxDepth: depthLimitReached ? maxDepth : nil))
    }
    return (
      lines.joined(separator: "\n"), indexed,
      elementLimitReached || depthLimitReached, hasUnreadable, focusedID
    )
  }
}
