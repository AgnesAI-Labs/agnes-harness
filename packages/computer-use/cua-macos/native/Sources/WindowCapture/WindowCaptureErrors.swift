// DSH-style pre-dispatch/read failures for window capture and pixel input.
struct WindowUnavailable: Error {}
struct WindowChanged: Error {}
struct SnapshotStale: Error {}
