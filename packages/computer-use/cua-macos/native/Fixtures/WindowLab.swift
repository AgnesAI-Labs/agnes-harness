import AppKit

// A disposable AppKit document. The parent can request a label change and minimization via
// stdin. Only the caller under test can restore the window, through AX.
let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.finishLaunching()
let window = NSWindow(
  contentRect: NSRect(x: 150, y: 200, width: 420, height: 140),
  styleMask: [.titled, .miniaturizable], backing: .buffered, defer: false)
window.title = "AGHWindowLab"
window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
window.isReleasedWhenClosed = false
let label = NSTextField(labelWithString: "AGH Computer Use · Window Test")
label.frame = NSRect(x: 25, y: 56, width: 375, height: 28)
window.contentView?.addSubview(label)

func notify(_ state: UInt8) {
  FileHandle.standardOutput.write(Data([state]))
}
for (event, state) in [
  (NSWindow.didMiniaturizeNotification, UInt8(2)),
  (NSWindow.didDeminiaturizeNotification, UInt8(3)),
] {
  _ = NotificationCenter.default.addObserver(forName: event, object: window, queue: .main) { _ in
    notify(state)
  }
}
// Creating even an unordered window registers it with WindowServer. Keep
// the initial AX and WindowServer inventories identical until the command.
var extraWindow: NSWindow?
if CommandLine.arguments.contains("--foreground") {
  window.title = "Foreground witness"
  window.setFrameOrigin(NSPoint(x: 600, y: 200))
  window.makeKeyAndOrderFront(nil)
  app.activate()
} else {
  window.orderBack(nil)
  window.makeKey()
}
DispatchQueue.main.async {
  notify(1)
  DispatchQueue.global().async {
    var command = FileHandle.standardInput.readData(ofLength: 1)
    while command == Data([6]) {
      DispatchQueue.main.async {
        window.title += " · Next"
        window.setFrameOrigin(NSPoint(x: window.frame.minX + 15, y: window.frame.minY))
        notify(6)
      }
      command = FileHandle.standardInput.readData(ofLength: 1)
    }
    if command == Data([2]) {
      DispatchQueue.main.async {
        label.stringValue = "External fixture update"
        label.setAccessibilityLabel("External fixture update")
        notify(4)
      }
      command = FileHandle.standardInput.readData(ofLength: 1)
    }
    guard command == Data([1]) else { exit(1) }
    DispatchQueue.main.async { window.miniaturize(nil) }
    guard FileHandle.standardInput.readData(ofLength: 1) == Data([2]) else { exit(1) }
    DispatchQueue.main.async {
      let sibling = NSWindow(
        contentRect: NSRect(x: 170, y: 390, width: 380, height: 130),
        styleMask: [.titled, .miniaturizable], backing: .buffered, defer: false)
      sibling.title = "AGHWindowLab"
      extraWindow = sibling
      sibling.orderBack(nil)
      notify(4)
    }
    guard FileHandle.standardInput.readData(ofLength: 1) == Data([3]) else { exit(1) }
    DispatchQueue.main.async {
      let sheet = NSWindow(
        contentRect: NSRect(x: 0, y: 0, width: 260, height: 80),
        styleMask: [.titled], backing: .buffered, defer: false)
      window.beginSheet(sheet)
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { notify(5) }
    }
  }
}
let owner = getppid()
Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in
  if getppid() != owner { exit(0) }
}
DispatchQueue.main.asyncAfter(deadline: .now() + 30) { exit(0) }
app.run()
