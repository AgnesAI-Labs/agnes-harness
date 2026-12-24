import AppKit

// Private AX evidence only. Never resolve paths, read the filesystem, or
// accept a model-supplied URL. The window and the item must both advertise
// local directories and the hit must be a direct selectable child.
struct FolderPointer: Equatable {
  let document: Data
  let destination: Data
  let selected: Bool

  static func child(_ url: URL, of document: String, named name: String) -> Bool {
    guard document.hasPrefix("file:///"), document.hasSuffix("/"),
      let parent = URL(string: document), parent.absoluteString == document,
      parent.host?.isEmpty != false, parent.query == nil, parent.fragment == nil,
      parent.standardized.absoluteString == document,
      !name.isEmpty, !name.contains("."), !name.contains("/"), !name.contains(":"),
      !name.contains("\\"), !name.contains("%"), !PixelControl.sensitive(name),
      !name.unicodeScalars.contains(where: CharacterSet.controlCharacters.contains),
      url.baseURL == nil, url.hasDirectoryPath
    else { return false }
    let expected = parent.appendingPathComponent(name, isDirectory: true)
    return url.absoluteString.utf8.elementsEqual(expected.absoluteString.utf8)
  }

  init?(_ control: Control, label: String?) {
    let node = control.node
    guard [kAXRowRole, kAXImageRole, kAXGroupRole].contains(control.role),
      control.identity?.parent != nil, let label,
      let url = node.read(kAXURLAttribute) as? URL,
      let raw = node.read(kAXSelectedAttribute), CFGetTypeID(raw) == CFBooleanGetTypeID(),
      let selected = raw as? Bool,
      let document = control.window.ax.read(kAXDocumentAttribute) as? String,
      Self.child(url, of: document, named: label)
    else { return nil }
    do {
      if let role = try node.subrole() {
        guard control.role == kAXRowRole,
          [kAXTableRowSubrole, kAXOutlineRowSubrole].contains(role) else { return nil }
      }
    } catch { return nil }
    self.document = Data(document.utf8)
    destination = Data(url.absoluteString.utf8)
    self.selected = selected
  }

  static func permits(_ input: PointerRequest) -> Bool {
    guard case .click(let press) = input.operation, !press.extended, !input.pixel else { return false }
    if press.button == .right { return press.flags.isEmpty }
    return press.button == .left && (press.flags.isEmpty || (press.count == 1
      && (press.flags == .maskCommand || press.flags == .maskShift)))
  }

  // Do not infer a shift range from an unknown anchor or a partial list.
  static func matches<T: Hashable>(
    _ after: [T], before: [T], target: T, order: [T], flags: CGEventFlags
  ) -> Bool {
    guard before.count <= 1, Set(order).count == order.count,
      Set(after).count == after.count, let index = order.firstIndex(of: target),
      before.allSatisfy(order.contains)
    else { return false }
    if flags.isEmpty { return after == [target] }
    if flags == .maskCommand { return Set(after) == Set(before).symmetricDifference([target]) }
    guard flags == .maskShift, let anchor = before.first, let start = order.firstIndex(of: anchor)
    else { return false }
    return Set(after) == Set(order[min(start, index)...max(start, index)])
  }
}

extension Observation {
  func folderCollection(_ item: ElementState) -> TreeIdentity<AXUIElement>? {
    guard complete, visual == nil, let folder = item.folder,
      let parent = item.control.identity?.parent, parent == context.focus,
      let row = elements.first(where: { $0.control.node == parent })?.control.identity,
      selectionAttribute(row.role) != nil, let before = row.selection, before.count <= 1,
      before.contains(item.control.node) == folder.selected,
      parent.read(kAXChildrenAttribute) as? [AXUIElement] == elements.compactMap({
        $0.control.identity?.parent == parent ? $0.control.node : nil
      })
    else { return nil }
    return row
  }

  // Only a verified change to this collection's selection is expected
  // between clicks. Compare every other ancestor with its original record.
  func checkFolderSelection(_ item: ElementState, flags: CGEventFlags) throws {
    guard let collection = folderCollection(item), let before = collection.selection,
      let name = selectionAttribute(collection.role),
      let original = item.folder, let latest = FolderPointer(item.control, label: item.rawLabel),
      latest.document == original.document, latest.destination == original.destination,
      let selected = collection.node.read(name) as? [AXUIElement], selected.count <= elements.count,
      latest.selected == selected.contains(item.control.node)
    else { throw Refusal.stale }
    let rows = elements.compactMap { $0.control.identity }
    let order = rows.filter { $0.parent == collection.node }.map(\.node)
    guard FolderPointer.matches(selected, before: before, target: item.control.node,
      order: order, flags: flags) else { throw Refusal.stale }
    try TreeIdentity.checkPath(item.control.node, in: rows) { old in
      var current = try TreeIdentity.read(old.node, role: old.role, window: window.window)
      guard old.node.read(kAXRoleAttribute) as? String == old.role else { throw Refusal.stale }
      if old.node == collection.node {
        guard current.selection == Array(selected.prefix(2)) else { throw Refusal.stale }
        current.selection = before
      }
      return current
    }
  }
}
