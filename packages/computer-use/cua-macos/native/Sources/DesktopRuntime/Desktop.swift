import AppKit
import MacPrivateAPI

// Accessed only on the serial worker. Only active entries can resolve input.
// A comparison survives a write, but can never authorize another one.
final class EvidenceStore {
  private(set) var active = [String: Observation]()
  private var comparisons = [String: Observation]()
  private var pixels = [String: PixelBaseline]()
  private var screenshots = [String: PixelObservation]()
  private var sequence = 0
  var hover: PointerHover?
  let semanticHover = AXHover<AXUIElement>()

  func target(window: String?, snapshot: String?) throws -> String {
    if let window { return window }
    let matches = active.values.filter { snapshot == nil || $0.id == snapshot }
    guard matches.count == 1, let current = matches.first else { throw Refusal.ambiguous }
    return current.target
  }

  func nextRevision(grant: Int, epoch: Int) -> [String: Int] {
    sequence += 1
    return [
      "controlEpoch": epoch, "grantRevision": grant, "geometryRevision": 1,
      "observationSeq": sequence,
    ]
  }

  func record(_ observation: Observation, pixels baseline: PixelBaseline?) {
    let target = observation.target
    discard(target)
    active[target] = observation
    pixels[target] = baseline
    if let visual = observation.visual {
      screenshots[target] = PixelObservation(
        target: target, window: visual.window, pid: observation.window.window.owner.pid,
        bounds: observation.window.rect, geometry: visual.geometry, regions: visual.regions,
        snapshotId: observation.id, expires: observation.expires,
        revision: observation.revision, identity: observation.window)
    }
  }

  func recordPixel(_ observation: PixelObservation) {
    discard(observation.target)
    screenshots[observation.target] = observation
  }

  func pixelObservation(_ target: String) -> PixelObservation? {
    screenshots[target]
  }

  func baseline(_ target: String) -> Observation? {
    active[target] ?? comparisons[target]
  }

  func pixelBaseline(for observation: Observation) throws -> PixelBaseline {
    guard let baseline = pixels[observation.target], baseline.observation == observation.id,
      observation.visual?.window == baseline.window
    else { throw Refusal.stale }
    return baseline
  }

  private func clearInput(_ target: String) {
    semanticHover.clear(target)
    if hover?.scope.target == target { hover = nil }
  }

  func retire(_ target: String) {
    clearInput(target)
    screenshots.removeValue(forKey: target)
    if let current = active.removeValue(forKey: target) { comparisons[target] = current }
  }

  func discard(_ target: String) {
    clearInput(target)
    active[target] = nil
    comparisons[target] = nil
    pixels[target] = nil
    screenshots[target] = nil
  }

  func retain(_ windows: WindowStore) {
    let catalog = Set(windows.catalog.values)
    let previous = Set(active.keys).union(comparisons.keys).union(screenshots.keys)
    for target in previous
    where windows.identities[target] == nil && !catalog.contains(target) {
      discard(target)
    }
  }

  func evictExpired(grant: Int, epoch: Int, now: ContinuousClock.Instant = .now) {
    for target in Set(active.keys).union(comparisons.keys).union(screenshots.keys) {
      if let shot = screenshots[target],
        shot.expires <= now || shot.revision["grantRevision"] != grant
          || shot.revision["controlEpoch"] != epoch
      {
        discard(target)
        continue
      }
      if let entry = baseline(target),
        entry.expires <= now || entry.revision["grantRevision"] != grant
          || entry.revision["controlEpoch"] != epoch
      {
        discard(target)
      }
    }
  }

  func consumeTree(_ target: String, sample: (Observation) throws -> TreeDelta) throws -> TreeDelta {
    clearInput(target)
    return try TreeDelta.consume(target, active: &active, comparisons: &comparisons, sample: sample)
  }
}

final class Desktop {
  let process: ProcessRef
  let app: String
  let namespace = ref()
  let instance: String
  let label: String
  let ownedSample: Bool
  let sampleStep: Bool
  let directedKeys: Bool
  let model: Bool
  let authorizedDesktop: Bool
  let nativeAcceptance: PrivateAcceptance?
  let dragTiming: PointerRequest.DragTiming
  let clipboard: Bool
  // The interactive CLI itself requires typing commands between reads.
  var tracksObservations: Bool { model || authorizedDesktop || ownedSample }
  let access: SessionFence
  var showPreflights = ShowPreflights<NSRunningApplication, AXUIElement>()
  private(set) var windowStore = WindowStore()
  // Unpublished candidates can only be used to re-identify a window during
  // a fresh enumeration. They never appear in windows or resolve a write.
  private(set) var priorWindows: WindowStore?
  // Element observations are kept separately from the evidence store. They
  // bind AX elements to decimal ids for app-level and menu actions.
  var elementSnapshots: [String: ElementSnapshot] = [:]
  var elementSnapshotScopes: [String: String] = [:]
  var elementSnapshotSequence = 0

  func rememberDocumentWindows(_ previous: WindowStore) {
    priorWindows = previous
  }

  func withdrawWindows() {
    if priorWindows == nil { priorWindows = windowStore }
    windowStore = WindowStore()
    evidence.retain(windowStore)
  }

  func finishDocumentWrite() {
    documentProtection = nil
    evidence.retain(WindowStore())
  }
  let evidence = EvidenceStore()
  var fieldWrite: FieldWrite?
  let pixelBudget = PixelBudget.shared
  var documentProtection: DocumentProtection?
  var needsCreatedEditor: Bool { documentProtection != nil }

  var windows: [String: WindowIdentity] { windowStore.identities }
  var publishedWindows: [Object] { windowStore.published }
  var windowSnapshot: WindowSnapshot? { windowStore.snapshot }
  var minimizedTargets: Set<String> { windowStore.minimized }
  var lastMinimized: WindowIdentity? {
    get { windowStore.lastMinimized }
    set { windowStore.lastMinimized = newValue }
  }
  var observations: [String: Observation] { evidence.active }
  var hover: PointerHover? {
    get { evidence.hover }
    set { evidence.hover = newValue }
  }

  init(
    process: ProcessRef, ownedSample: Bool, access: SessionFence,
    model: Bool = false, authorizedDesktop: Bool = false, clipboard: Bool = false,
    sampleStep: Bool = false, stepKeys: Bool = false, app: String = ref(),
    nativeAcceptance: PrivateAcceptance? = nil, dragTiming: PointerRequest.DragTiming = .standard
  ) throws {
    self.app = app
    self.instance = "\(namespace):app:1"
    self.process = process
    self.label = short(try process.validate().localizedName ?? process.bundle)
    self.ownedSample = ownedSample
    self.sampleStep = sampleStep
    self.directedKeys = (stepKeys || access.appMode) && authorizedDesktop && !ownedSample
    self.model = model
    self.authorizedDesktop = authorizedDesktop
    self.nativeAcceptance = authorizedDesktop && !ownedSample ? nativeAcceptance : nil
    self.dragTiming = dragTiming
    self.clipboard = clipboard && authorizedDesktop && model && !ownedSample
    self.access = access
  }

  func publishWindows(_ next: WindowStore) {
    priorWindows = nil
    for (target, prior) in windows {
      guard let fresh = next.identities[target] else { continue }
      let focus = next.snapshot?.rows[target]?.focus
      if prior.title != fresh.title || prior.rect != fresh.rect
        || prior.pointerDisplay != fresh.pointerDisplay || prior.placement != fresh.placement
        || focus == nil || focus != windowSnapshot?.rows[target]?.focus {
        evidence.discard(target)
      }
    }
    evidence.retain(next)
    windowStore = next
    let livePublic = Set(next.identities.values.compactMap { identity -> String? in
      (identity.screenID ?? identity.catalogID ?? identity.window.binding.number).map(String.init)
    }).union(next.catalog.keys.map(String.init))
    pruneElementSnapshots(liveWindows: livePublic)
    var recipients = windows.mapValues {
      WindowActivity.Recipient(pid: $0.window.owner.pid, id: $0.screenID, ax: $0.window.ax)
    }
    for (token, layer) in next.metadataTargets {
      recipients[token] = WindowActivity.Recipient(pid: layer.pid, id: layer.id, ax: nil)
    }
    access.windowActivity?.publish(recipients)
  }

  func invalidateWindows() {
    elementSnapshots.removeAll()
    elementSnapshotScopes.removeAll()
    publishWindows(WindowStore())
  }

  func retireObservation(_ target: String) { evidence.retire(target) }

  func readTree(
    _ identity: WindowIdentity, context: AXContext, options: StateOptions,
    budget: AXReadBudget, validate: () throws -> Void
  ) throws -> AXReadResult<SnapshotRows<ElementState>> {
    // AX checks cancellation and lease ownership at every attribute. Probe
    // desktop and screen access at the traversal boundaries and per control.
    let tree = try identity.window.snapshotResult(
      depth: options.depth, limit: options.limit, readBudget: budget)
    let nodes = try SnapshotRows(tree.controls, limit: options.limit) { control in
      try validate()
      if authorizedDesktop {
        try demand(
          control.node.belongs(to: process.pid)
            && ((control.menu && options.includeMenus && identity.window.readOnly)
              || CFEqual(control.node, identity.window.ax)
              || control.node.same(kAXWindowAttribute, identity.window.ax)))
      }
      var state = ElementState(control)
      if authorizedDesktop, !ownedSample, !identity.window.readOnly, tree.complete, state.enabled,
        control.identity?.parent == context.focus {
        state.folder = FolderPointer(control, label: state.rawLabel)
      }
      return state
    }
    return AXReadResult(
      controls: nodes, hasUnreadableElements: tree.hasUnreadableElements, limits: tree.limits)
  }
}

// MethodCall has validated the parameter types. Enforce this provider's
// traversal ceilings locally. showDiff can always return a fresh full tree.
struct StateOptions {
  let depth, limit: Int
  let details, includeMenus: Bool

  init(_ params: Object, screenshot: Bool = false) throws {
    includeMenus = params["includeMenus"] as? Bool == true
    guard !screenshot || !includeMenus else { throw Refusal.forbidden }
    // Only the isolated screenshot fixture needs the old small checkbox search.
    depth = try params["maxDepth"] == nil ? (screenshot ? 8 : 50) : params.number("maxDepth")
    limit = try params["maxElements"] == nil ? (screenshot ? 200 : 5000) : params.number("maxElements")
    try AXTraversal.validate(depth: depth, limit: limit)
    details = params["details"] as? Bool == true
  }
}
