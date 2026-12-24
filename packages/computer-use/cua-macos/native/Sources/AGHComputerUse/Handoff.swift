#if DEBUG || AGH_RELEASE
  import AppKit

  // One private child per revision. No lease, screenshot, accessibility,
  // network, text field or application selection in this process.
  @MainActor
  func handoffChoice(paused: Bool) -> String {
    let parent = getppid()
    guard parent > 1 else { return "cancel" }
    let app = NSApplication.shared
    app.setActivationPolicy(.accessory)
    app.finishLaunching()
    let alert = NSAlert()
    alert.messageText = paused ? "电脑操作已暂停" : "请自行完成登录、验证或操作"
    alert.informativeText = """
      等待期间不会读取窗口或输入。请勿向助手提供密码或验证码。
      继续检查时，请在原会话确认应用，再重新选择运行中的应用。仅检查窗口，不会发送或重做之前的操作。
      """
    let choices = paused
      ? [("取消任务", "cancel"), ("继续检查", "continue"), ("延长 30 分钟", "extend")]
      : [("取消任务", "cancel"), ("暂停", "pause"), ("重新检查", "recheck"), ("延长 30 分钟", "extend")]
    for (title, _) in choices { alert.addButton(withTitle: title) }
    alert.buttons.first?.keyEquivalent = "\u{1b}"
    let watch = Timer(timeInterval: 1, repeats: true) { _ in
      if getppid() != parent { exit(77) }
    }
    RunLoop.main.add(watch, forMode: .common)
    defer { watch.invalidate() }
    let index = alert.runModal().rawValue - NSApplication.ModalResponse.alertFirstButtonReturn.rawValue
    return choices.indices.contains(index) ? choices[index].1 : "cancel"
  }
#endif
