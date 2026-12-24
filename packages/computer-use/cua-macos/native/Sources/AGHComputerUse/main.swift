import CUAFeatures
import Foundation

// Local entry points only. No unauthenticated command transport.
var arguments = Array(CommandLine.arguments.dropFirst())
#if DEBUG || AGH_RELEASE
  do {
    if arguments.count == 3 && arguments[0] == "--launch" {
      try IndependentLaunch.launch(arguments[1], digest: arguments[2])
      exit(0)
    }
    if arguments == ["--serve-shared"] {
      try SharedHelperServer.run()
    }
    if arguments.count == 3 && arguments[0] == "--independent" {
      try IndependentLaunch.receive(path: arguments[1], verb: arguments[2])
      arguments = [arguments[2]]
    } else if let verb = arguments.first, [
      "--desktop-session", "--model-session", "--pair-session", "--sample-session", "--app-pair"
    ].contains(verb) {
      exit(77)
    }
  } catch { exit(77) }
#endif

switch arguments {
case ["--probe"]:
  FileHandle.standardOutput.write(try JSONEncoder().encode(Permissions.probe()))
case ["--self-test"]:
  guard Permissions.denied.allowed.isEmpty else { exit(1) }
  print("agh-cu-v2")
#if DEBUG || AGH_RELEASE
  case [], ["--permissions"]:
    do { try MainActor.assumeIsolated { try PermissionGuideController.run() } } catch { exit(77) }
  case let args where args.count == 2 && args[0] == "--permissions":
    do {
      try MainActor.assumeIsolated { try PermissionGuideController.run(selection: args[1]) }
    } catch { exit(77) }
  case let args where args.count == 4 && args[0] == "--permissions" && args[2] == "--owner":
    guard let owner = pid_t(args[3]), owner > 1 else { exit(77) }
    do {
      try MainActor.assumeIsolated {
        try PermissionGuideController.run(selection: args[1], owner: owner)
      }
    } catch { exit(77) }
  case let args where args.count == 2 && args[0] == "--desktop-peer-status":
    print(desktopPeerStatus(args[1]))
  case let args where args.count == 3 && args[0] == "--desktop-catalog"
    && ["listApps", "findApps"].contains(args[2]):
    do {
      let runningOnly = args[2] == "listApps"
      var query: String?
      if !runningOnly {
        let input = FileHandle.standardInput.readData(ofLength: 4097)
        guard input.count <= 4096, let text = String(data: input, encoding: .utf8) else { exit(77) }
        query = text.isEmpty ? nil : text.lowercased()
      }
      try FileHandle.standardOutput.write(contentsOf: desktopCatalog(
        args[1], runningOnly: runningOnly, query: query))
    } catch { exit(77) }
  case ["--catalog-check"]:
    do {
      try PermissionGuideController.checkDesktop()
      print("agh-cu-catalog-v2")
    } catch { exit(77) }
  case ["--guide-check"]:
    do {
      print(try PermissionGuideController.check() ? "agh-cu-guide-v1" : "input-isolated")
    } catch { exit(77) }
  case ["--clipboard-watch"]:
    do { try ClipboardWatch.run() } catch { exit(77) }
  case ["--control-epoch"]:
    do { FileHandle.standardOutput.write(try LocalStop.snapshot()) } catch { exit(77) }
  case ["--stop-all"]:
    do { FileHandle.standardOutput.write(try LocalStop.stopAll()) } catch { exit(77) }
  case ["--handoff"], ["--handoff-paused"]:
    print(MainActor.assumeIsolated { handoffChoice(paused: CommandLine.arguments[1] == "--handoff-paused") })
  case ["--key-watch"]:
    do { try KeyWatch.run() } catch { exit(77) }
#endif
#if DEBUG && !AGH_RELEASE
  case ["--app-pair"]:
    do { try ApplicationPairing.run() } catch { exit(77) }
#endif
#if DEBUG
  case ["--model-session"]:
    do { try LocalPairing.start(model: true) } catch { exit(77) }
  case ["--pair-session"]:
    do { try LocalPairing.start() } catch { exit(77) }
  case ["--sample-session"]:
    do { try sampleSession() } catch { exit(77) }
  case ["--sample-windows"]:
    runSample()
  case ["--diagnostic-ipc"]:
    do { try DiagnosticSession.run() } catch { exit(77) }
#endif
default:
  exit(77)
}
