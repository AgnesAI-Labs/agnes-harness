#if DEBUG || AGH_RELEASE
  import Foundation

  // A minimized window or a window in another Space still has a window ID.
  // Debounce transient misses separately from the initial Settings launch.
  struct SettingsLifetime {
    enum Observation {
      case visible(CGRect)
      case hidden, missing, terminated
    }
    enum Action: Equatable {
      case show(CGRect)
      case hide, close
    }
    private var seen = false
    private var missingSince: ContinuousClock.Instant?

    mutating func update(_ observation: Observation, now: ContinuousClock.Instant) -> Action {
      switch observation {
      case .terminated: return .close
      case .visible(let frame):
        seen = true
        missingSince = nil
        return .show(frame)
      case .hidden:
        missingSince = nil
        return .hide
      case .missing:
        let start = missingSince ?? now
        missingSince = start
        let grace: Duration = seen ? .milliseconds(300) : .seconds(8)
        return now >= start + grace ? .close : .hide
      }
    }
  }
#endif
