import Foundation

// DSH-style pre-dispatch/read failures for window capture and pixel input.
struct CaptureLimit: Error {}
struct CaptureTimeout: Error {}
struct CaptureBusy: Error {}
struct CaptureEncodingFailure: Error {}
struct CaptureProviderFailure: Error {
  enum Stage { case enumeration, image }
  let stage: Stage
  let domain: String
  let code: Int
  init(_ stage: Stage, _ error: Error) {
    self.stage = stage
    domain = (error as NSError).domain
    code = (error as NSError).code
  }
}
struct WindowUnavailable: Error {}
struct WindowChanged: Error {}
struct SnapshotStale: Error {}
