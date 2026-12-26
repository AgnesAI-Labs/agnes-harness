#if DEBUG || AGH_RELEASE
  import AppKit
  import SwiftUI

  struct PermissionGuideView: View {
    @ObservedObject var state: PermissionState
    let width: CGFloat

    var body: some View {
      VStack(spacing: 10) {
        if state.damaged {
          HStack {
            Text("安装副本已更改，请回到电脑控制更新组件。")
            Button("关闭", action: state.dismiss)
          }
        } else if state.completed {
          Label("已允许\(state.selected.name)", systemImage: "checkmark.circle.fill")
            .foregroundStyle(.green).font(.headline)
            .frame(minHeight: 55)
        } else {
          guide
        }
      }
      .padding(.horizontal, 16).padding(.vertical, 13)
      .frame(width: width)
      .background(.regularMaterial, in: RoundedRectangle(cornerRadius: 20))
      .overlay(RoundedRectangle(cornerRadius: 20).strokeBorder(.primary.opacity(0.13)))
      .onChange(of: state.showHelp) { state.resize() }
      .onChange(of: state.completed) { state.resize() }
      .onChange(of: state.damaged) { state.resize() }
      .task(id: state.completed) {
        guard state.completed else { return }
        do { try await Task.sleep(for: .milliseconds(1150)) } catch { return }
        state.refresh()
        if state.completed { state.dismiss() }
      }
    }

    @ViewBuilder private var guide: some View {
      let kind = state.selected
      HStack(spacing: 10) {
        Image(systemName: "hand.point.up.left").foregroundStyle(Color.accentColor).font(.title2)
        Text("请开启\(kind.name)权限。若列表中没有此应用，请将它拖入列表。")
          .font(.system(size: 14, weight: .medium)).fixedSize(horizontal: false, vertical: true)
        Spacer(minLength: 0)
        Button {
          state.showHelp.toggle()
        } label: {
          Image(systemName: "questionmark.circle")
        }
        .buttonStyle(.plain).help("其他添加方式").accessibilityLabel("其他添加方式")
      }
      HStack(spacing: 10) {
        Image(nsImage: NSWorkspace.shared.icon(forFile: Bundle.main.bundlePath))
          .resizable().frame(width: 32, height: 32)
        Text(InstalledApp.filename).font(.system(size: 15, weight: .medium))
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 12).padding(.vertical, 6)
      .background(.background, in: RoundedRectangle(cornerRadius: 10))
      .overlay { DragSource(state: state) }
      if state.showHelp {
        VStack(alignment: .leading, spacing: 8) {
          Text("系统设置 → 隐私与安全性 → \(kind == .screen ? "录屏与系统录音" : kind.name)")
            .font(.callout.bold())
          Text("可用“＋”添加此应用。若没有添加入口，请按系统提示操作。若系统要求重启，请退出并重新打开配套应用。受管理的设备请联系管理员。")
          Text("~/Applications/" + InstalledApp.filename).font(.caption.monospaced())
          HStack {
            Button("在 Finder 中显示") {
              guard let url = state.current() else { return }
              NSWorkspace.shared.activateFileViewerSelecting([url])
            }
            Button("打开设置") { state.openSettings(kind) }
            if !state.requested.contains(kind) {
              Button("系统提示") { state.request(kind) { $0.requestFromButton() } }
            }
          }
        }.font(.callout).fixedSize(horizontal: false, vertical: true)
      }
    }
  }
  private struct DragSource: NSViewRepresentable {
    let state: PermissionState
    func makeNSView(context: Context) -> AppIcon {
      let view = AppIcon()
      view.state = state
      view.setAccessibilityLabel("将 AGH Computer Use 拖入系统设置")
      return view
    }
    func updateNSView(_ view: AppIcon, context: Context) {}
  }

  private final class AppIcon: NSView, NSDraggingSource {
    weak var state: PermissionState?
    override var mouseDownCanMoveWindow: Bool { false }
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
    override func mouseDown(with event: NSEvent) {}
    override func mouseDragged(with event: NSEvent) {
      guard let url = state?.current() else { return }
      let item = NSDraggingItem(pasteboardWriter: url as NSURL)
      let point = convert(event.locationInWindow, from: nil)
      item.setDraggingFrame(
        NSRect(x: point.x - 24, y: point.y - 24, width: 48, height: 48),
        contents: NSWorkspace.shared.icon(forFile: url.path))
      beginDraggingSession(with: [item], event: event, source: self)
    }
    func draggingSession(
      _ session: NSDraggingSession, sourceOperationMaskFor context: NSDraggingContext
    ) -> NSDragOperation { .copy }
    func draggingSession(
      _ session: NSDraggingSession, endedAt screenPoint: NSPoint, operation: NSDragOperation
    ) {
      state?.refresh()
      if operation.isEmpty { state?.showHelp = true }
    }
  }
#endif
