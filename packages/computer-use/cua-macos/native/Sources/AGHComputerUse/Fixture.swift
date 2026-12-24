#if DEBUG
  import AppKit
  import CUAFeatures

  // This app has no IPC command handler. The parent must operate its actual AX controls.
  final class SampleWindow: NSWindow {
    private let receiver = SampleReceiver()
    private var created: SampleWindow?

    @objc func newDocument(_ sender: Any) {
      let window = SampleWindow("Sample C", 120)
      created = window
      window.makeKeyAndOrderFront(nil)
      window.makeFirstResponder(window.text)
    }

    let text = NSTextView(frame: NSRect(x: 12, y: 55, width: 330, height: 86))
    let toggle = NSButton(checkboxWithTitle: "Reviewed", target: nil, action: nil)
    init(_ name: String, _ offset: CGFloat) {
      super.init(
        contentRect: NSRect(x: 90 + offset, y: 100 + offset, width: name == "Sample C" ? 560 : 360, height: 160),
        // Standard zoom controls can publish detached AX groups while the OS
        // builds its tiling menu. This fixture only needs document controls.
        styleMask: [.titled], backing: .buffered, defer: false)
      animationBehavior = .none
      title = name
      isReleasedWhenClosed = false
      text.isRichText = false
      text.isAutomaticTextCompletionEnabled = false
      text.setAccessibilityLabel("Notes")
      text.string = name.hasSuffix("B") ? "Protected draft" : ""
      toggle.frame = NSRect(x: 12, y: 12, width: 180, height: 26)
      contentView?.addSubview(text)
      contentView?.addSubview(toggle)
      if name == "Sample B" {
        let button = receiver.button()
        button.frame = NSRect(x: 200, y: 10, width: 145, height: 32)
        contentView?.addSubview(button)
      }
      if name == "Sample A" {
        let button = NSButton(title: "New Document", target: self, action: #selector(newDocument(_:)))
        button.frame = NSRect(x: 200, y: 10, width: 145, height: 32)
        contentView?.addSubview(button)
      }
      if name == "Sample C" {
        let scroll = NSScrollView(frame: NSRect(x: 365, y: 10, width: 180, height: 140))
        scroll.scrollerStyle = .legacy
        scroll.hasVerticalScroller = true
        let page = NSView(frame: NSRect(x: 0, y: 0, width: 140, height: 1140))
        scroll.documentView = page
        scroll.contentView.scroll(to: NSPoint(x: 0, y: 1000))
        scroll.reflectScrolledClipView(scroll.contentView)
        contentView?.addSubview(scroll)
      }
      orderBack(nil)
    }
  }

  func runSample() {
    let app = NSApplication.shared
    app.setActivationPolicy(.regular)
    app.finishLaunching()
    let windows = [SampleWindow("Sample A", 0), SampleWindow("Sample B", 60)]
    let menu = NSMenu()
    menu.addItem(withTitle: "Sample", action: nil, keyEquivalent: "").submenu = NSMenu()
    let file = NSMenu(title: "File")
    file.addItem(
      withTitle: "New Document", action: #selector(SampleWindow.newDocument(_:)), keyEquivalent: "n"
    ).target = windows[0]
    menu.addItem(withTitle: "File", action: nil, keyEquivalent: "").submenu = file
    app.mainMenu = menu
    let owner = getppid()
    guard owner > 1 else { exit(1) }
    Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { _ in
      if getppid() != owner { exit(0) }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 60) { exit(0) }
    withExtendedLifetime(windows) {
      // Advertise readiness only after AppKit has completed layout on the run loop.
      DispatchQueue.main.async {
        for window in windows {
          window.contentView?.layoutSubtreeIfNeeded()
          window.displayIfNeeded()
        }
        windows[0].makeKey()
        DispatchQueue.main.async { FileHandle.standardOutput.write(Data([1])) }
      }
      app.run()
    }
  }
#endif
#if DEBUG
  import CUAFeatures
  func sampleSession() throws {
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    guard let url = Bundle.main.executableURL,
      Bundle.main.bundleIdentifier == "ai.agnes.computer-use.debug"
    else { exit(77) }
    let child = Process()
    child.executableURL = url
    child.arguments = ["--sample-windows"]
    let ready = Pipe()
    child.standardInput = FileHandle.nullDevice
    child.standardOutput = ready
    child.standardError = FileHandle.nullDevice
    try child.run()
    guard ready.fileHandleForReading.readData(ofLength: 1) == Data([1]),
      let target = NSRunningApplication(processIdentifier: child.processIdentifier)
    else { exit(77) }
    DispatchQueue.global().async {
      do { try DiagnosticSession.run(target: target, sample: true) } catch { exit(77) }
    }
    app.run()
    child.terminate()
  }
#endif

// Compiled directly by build-fixtures.mjs, outside the helper target. A fixture
// has no DesktopRuntime, command channel, private approval UI or automation.
#if AGH_CUA_FIXTURE_A || AGH_CUA_FIXTURE_B
  #if AGH_RELEASE || DEBUG || (AGH_CUA_FIXTURE_A && AGH_CUA_FIXTURE_B)
    #error("Choose exactly one standalone test fixture without helper build flags")
  #else
    import AppKit

    @MainActor
    final class FixtureEditor: NSObject, NSApplicationDelegate {
      #if AGH_CUA_FIXTURE_A
        static let identifier = "ai.agnes.cua.fixture.a"
        static let variant = "A"
        static let right = false
      #else
        static let identifier = "ai.agnes.cua.fixture.b"
        static let variant = "B"
        static let right = true
      #endif

      private var window: NSWindow?

      static func main() {
        guard Bundle.main.bundleIdentifier == identifier else { exit(77) }
        let delegate = FixtureEditor()
        let app = NSApplication.shared
        app.delegate = delegate
        app.setActivationPolicy(.regular)
        withExtendedLifetime(delegate) { app.run() }
      }

      func applicationDidFinishLaunching(_ notification: Notification) {
        guard let screen = NSScreen.main else { exit(77) }
        let visible = screen.visibleFrame
        let width = min(480, floor((visible.width - 48) / 2))
        let height = min(340, visible.height - 48)
        let x = Self.right ? visible.midX + 8 : visible.midX - 8 - width
        let frame = NSRect(x: x, y: visible.midY - height / 2, width: width, height: height)
        let editor = NSWindow(contentRect: frame,
          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
        editor.contentMinSize = NSSize(width: 260, height: 140)
        editor.isReleasedWhenClosed = false
        editor.isRestorable = false
        editor.isMovable = true
        editor.animationBehavior = .none
        let chinese = Bundle.main.preferredLocalizations.first == "zh-Hans"
        let name = "AGH Fixture " + Self.variant
        editor.title = name + (chinese ? " · 编辑窗口" : " · Editor")
        editor.setAccessibilityIdentifier(Self.identifier + ".window")

        let text = NSTextView(frame: NSRect(origin: .zero, size: frame.size))
        text.isEditable = true
        text.isSelectable = true
        text.isRichText = false
        text.importsGraphics = false
        text.isAutomaticTextCompletionEnabled = false
        text.isAutomaticTextReplacementEnabled = false
        text.isAutomaticSpellingCorrectionEnabled = false
        text.isAutomaticQuoteSubstitutionEnabled = false
        text.isAutomaticDashSubstitutionEnabled = false
        text.isContinuousSpellCheckingEnabled = false
        text.font = .systemFont(ofSize: 16)
        text.textContainerInset = NSSize(width: 12, height: 12)
        text.autoresizingMask = [.width, .height]
        text.setAccessibilityIdentifier(Self.identifier + ".draft")
        text.setAccessibilityLabel((chinese ? "草稿 " : "Draft ") + Self.variant)
        text.string = "AGH-T10-" + Self.variant
        editor.contentView = text
        window = editor
        editor.makeKeyAndOrderFront(nil)
        editor.makeFirstResponder(text)
      }

      func applicationShouldTerminateAfterLastWindowClosed(_ sender: NSApplication) -> Bool { true }
    }
  #endif
#endif
