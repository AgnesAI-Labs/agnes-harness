import AppKit

// A disposable AppKit document. The parent can request a label change and minimization via
// stdin. Only the caller under test can restore the window, through AX.
let remote = CommandLine.arguments.contains("--other-space")
let app = NSApplication.shared
app.setActivationPolicy(.regular)
app.finishLaunching()
let window = NSWindow(
  contentRect: NSRect(x: 150, y: 200, width: 420, height: 140),
  styleMask: [.titled, .miniaturizable], backing: .buffered, defer: false)
window.title = "AGHWindowLab"
if !remote { window.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary] }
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
// The opt-in fixture only ever moves its own disposable window. No Space
// switch, activation, or event injection is needed to set up the receiver.
func parkOnOtherSpace() -> Bool {
  guard let lib = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY)
  else { return false }
  defer { dlclose(lib) }
  guard let connection = dlsym(lib, "SLSMainConnectionID"),
    let displays = dlsym(lib, "SLSCopyManagedDisplaySpaces"),
    let move = dlsym(lib, "SLSMoveWindowsToManagedSpace") else { return false }
  let cid = unsafeBitCast(connection, to: (@convention(c) () -> UInt32).self)()
  typealias Displays = @convention(c) (UInt32) -> Unmanaged<CFArray>?
  typealias Move = @convention(c) (UInt32, CFArray, UInt64) -> Void
  guard let rows = unsafeBitCast(displays, to: Displays.self)(cid)?.takeRetainedValue() as? [[String: Any]],
    let display = rows.first, let current = display["Current Space"] as? [String: Any],
    let active = current["ManagedSpaceID"] as? UInt64,
    let spaces = display["Spaces"] as? [[String: Any]],
    let other = spaces.first(where: {
      $0["type"] as? Int == 0 && $0["ManagedSpaceID"] as? UInt64 != active
    })?["ManagedSpaceID"] as? UInt64, other > 0 else { return false }
  unsafeBitCast(move, to: Move.self)(cid, [NSNumber(value: window.windowNumber)] as CFArray, other)
  return true
}
let editor = NSTextField(frame: NSRect(x: 25, y: 16, width: 375, height: 32))
let neighbor = NSTextField(frame: NSRect(x: 25, y: 92, width: 375, height: 32))
// Also model a control that samples its pressed state on the next UI update.
// A text field alone can focus on mouseDown without observing a full click.
var pressedAt: TimeInterval?
var observedPress = false
var completedClicks = 0
if CommandLine.arguments.contains("--foreground") {
  window.title = "Foreground witness"
  window.setFrameOrigin(NSPoint(x: 600, y: 200))
  window.makeKeyAndOrderFront(nil)
  app.activate()
} else {
  if remote {
    _ = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .leftMouseUp]) { event in
      guard event.window === window else { return event }
      if event.type == .leftMouseDown {
        pressedAt = event.timestamp
      } else if let start = pressedAt {
        observedPress = event.timestamp - start >= 1.0 / 60
        pressedAt = nil
        completedClicks += 1
      }
      return event
    }
    window.contentView?.addSubview(editor)
    window.contentView?.addSubview(neighbor)
    window.initialFirstResponder = neighbor
  }
  window.orderBack(nil)
  if !remote { window.makeKey() }
}
DispatchQueue.main.async {
  if remote {
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35) {
      guard parkOnOtherSpace() else { notify(0); exit(1) }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.85) {
      guard !window.isOnActiveSpace, window.makeFirstResponder(neighbor),
        editor.currentEditor() == nil else { notify(0); return }
      notify(1)
      DispatchQueue.global().async {
        while FileHandle.standardInput.readData(ofLength: 1) == Data([7]) {
          DispatchQueue.main.async {
            guard !window.isOnActiveSpace else { notify(10); return }
            guard pressedAt == nil, completedClicks == 1 else { notify(13); return }
            guard observedPress else { notify(14); return }
            guard neighbor.stringValue.isEmpty else { notify(11); return }
            guard let text = editor.currentEditor()?.string else { notify(12); return }
            notify(text.isEmpty ? 7 : text == "跨Space!" ? 8 : text == "跨Space" ? 9 : 0)
          }
        }
      }
    }
    return
  }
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
