import AppKit

// Two disposable documents with identically labelled fields. The parent can
// simulate interference. Editing uses AX or directed events from the parent.
let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.finishLaunching()
let layout = CommandLine.arguments.contains("--layout")
final class Draft: NSObject, NSWindowDelegate {
  func windowShouldClose(_ sender: NSWindow) -> Bool {
    let alert = NSAlert()
    alert.messageText = "Save changes to the test document?"
    alert.addButton(withTitle: "Cancel")
    alert.beginSheetModal(for: sender)
    return false
  }
}
let draft = Draft()
func document(_ name: String, x: CGFloat) -> (NSWindow, NSTextView, NSTextView) {
  let window = NSWindow(
    contentRect: NSRect(x: x, y: 200, width: 360, height: 268),
    styleMask: layout ? [.titled, .closable, .resizable, .miniaturizable] : [.titled], backing: .buffered, defer: false)
  window.title = name
  window.isReleasedWhenClosed = false
  func area(_ label: String, _ y: CGFloat) -> NSTextView {
    let view = NSTextView(frame: NSRect(x: 12, y: y, width: 330, height: 84))
    view.isRichText = false
    view.setAccessibilityLabel(label)
    view.setAccessibilityIdentifier(label)
    window.contentView?.addSubview(view)
    return view
  }
  let title = area("Heading", 110)
  let body = area("Body", 12)
  let level = NSSlider(value: 2, minValue: 0, maxValue: 10, target: nil, action: nil)
  level.frame = NSRect(x: 12, y: 220, width: 140, height: 30)
  level.setAccessibilityLabel("Level")
  let box = NSButton(checkboxWithTitle: "Option", target: nil, action: nil)
  box.frame = NSRect(x: 180, y: 220, width: 146, height: 30)
  window.contentView?.addSubview(level)
  window.contentView?.addSubview(box)
  window.orderBack(nil)
  return (window, title, body)
}

final class Documents: NSObject {
  var created: NSWindow?

  @objc func create(_ sender: Any) {
    guard created == nil else { return }
    let (window, heading, body) = document("Created", x: 140)
    heading.removeFromSuperview()
    created = window
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(body)
  }
}
let documents = Documents()

final class Receipts: NSObject {
  var count: UInt8 = 0
  @objc func record(_ sender: NSButton) { count += 1 }
}
let twins = CommandLine.arguments.contains("--twins")
var sibling: (NSWindow, NSTextView, NSTextView)?
let receipts = [Receipts(), Receipts()]
// Drain all setup references before entering the long-lived event loop.
let target = try autoreleasepool {
  sibling = document(twins ? "Target" : "Other", x: 460)
  sibling?.2.string = "Protected draft"
  let target = document("Target", x: 70)
  if CommandLine.arguments.contains("--documents") {
    let button = NSButton(title: "New Document", target: documents, action: #selector(Documents.create(_:)))
    button.frame = NSRect(x: 12, y: 198, width: 150, height: 22)
    target.0.contentView?.addSubview(button)
  }
  if layout {
    // A retained NSWindow can keep its off-screen layer after closing.
    _ = NotificationCenter.default.addObserver(forName: NSWindow.willCloseNotification,
      object: sibling?.0, queue: .main) { _ in sibling = nil }
    target.0.delegate = draft
    target.0.isDocumentEdited = true
  }
  if twins, let other = sibling {
    for (window, counter) in zip([target.0, other.0], receipts) {
      let box = window.contentView?.subviews.compactMap { $0 as? NSButton }.first
      box?.target = counter
      box?.action = #selector(Receipts.record)
    }
  } else if CommandLine.arguments.contains("--navigation") {
    target.1.removeFromSuperview()
    let file = Bundle.main.bundleURL.deletingLastPathComponent().appendingPathComponent("body.txt")
    target.2.string = "🥑\n月"
    try target.2.string.write(to: file, atomically: true, encoding: .utf8)
    target.0.representedURL = file
    target.2.setSelectedRange(NSRange(location: 2, length: 0))
  }
  if CommandLine.arguments.contains("--vision") {
    target.0.makeKeyAndOrderFront(nil)
    app.activate()
  }
  target.0.makeKey()
  target.0.makeFirstResponder(target.2)
  return target
}
let owner = getppid()
Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
  if getppid() != owner { exit(0) }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { exit(1) }
func ready() {
  FileHandle.standardOutput.write(Data([1]))
}
DispatchQueue.main.async {
  ready()
  DispatchQueue.global().async {
    while let command = FileHandle.standardInput.readData(ofLength: 1).first {
      DispatchQueue.main.sync {
        switch command {
        case 9 where layout:
          let open = target.0.attachedSheet != nil && target.0.isVisible && sibling == nil
          FileHandle.standardOutput.write(Data([open ? 9 : 0]))
          return
        case 1: target.0.makeFirstResponder(target.1)
        case 2: target.0.makeFirstResponder(target.2)
        case 3: target.2.string = "User change"
        case 4:
          target.0.makeKeyAndOrderFront(nil)
          target.0.makeFirstResponder(target.2)
          app.activate()
        case 8:
          target.2.setSelectedRange(NSRange(location: 2, length: 0))
          guard let other = sibling else { exit(1) }
          other.0.makeKeyAndOrderFront(nil)
          other.0.makeFirstResponder(other.2)
        case 6:
          sibling?.0.close()
          target.0.makeKeyAndOrderFront(nil)
          target.0.makeFirstResponder(target.2)
          app.activate()
        case 7:
          FileHandle.standardOutput.write(Data(receipts.map(\.count)))
          return
        case 5:
          guard let other = sibling else { exit(1) }
          other.0.setFrameOrigin(target.0.frame.origin)
          other.0.orderFront(nil)
        default: exit(1)
        }
        ready()
      }
    }
    exit(0)
  }
}
app.run()
