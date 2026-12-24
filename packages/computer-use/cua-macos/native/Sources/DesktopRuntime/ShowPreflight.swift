import AppKit

// Only read-only checks of an explicit target may issue this evidence.
// Once release, admission or dispatch begins, stale alone proves nothing.
struct ShowPreflightStale: Error {
  private let operation, tool, app, window: String
  private let grant, epoch: Int

  private init?(_ call: MethodCall) {
    guard call.kind == .show, !call.sample, !call.allowReopen,
      let handle = call.params["appHandle"] as? String,
      let target = call.params["windowId"] as? String else { return nil }
    operation = call.operation
    tool = call.toolUseId
    app = handle
    window = target
    grant = call.grant
    epoch = call.epoch
  }

  func matches(_ call: MethodCall) -> Bool {
    guard let other = Self(call) else { return false }
    return operation == other.operation && epoch == other.epoch && grant == other.grant
      && tool.utf8.elementsEqual(other.tool.utf8) && app.utf8.elementsEqual(other.app.utf8)
      && window.utf8.elementsEqual(other.window.utf8)
  }

  static func inspect<T>(_ call: MethodCall, _ read: () throws -> T) throws -> T {
    do { return try read() } catch Refusal.stale {
      guard let refusal = Self(call) else { throw Refusal.stale }
      throw refusal
    }
  }
}

// Only the serial Desktop worker owns this evidence. The signed listing and
// show share a tool use, but each must consume its own operation ID.
struct ShowSample<Front: Equatable, Element: Hashable> {
  struct Row: Equatable {
    var binding: AXWindowBinding<Element>
    var catalogID: CGWindowID?
    var state: WindowSnapshot.State
    var focus: WindowSnapshot.Focus?
    var readOnly: Bool
  }

  var id, instance: String
  var expires: ContinuousClock.Instant
  var rows: [String: Row]
  var published: [String]
  var complete, active: Bool
  var activity: Int
  var context: ShowContext<Front, Element>

  func verify(_ current: Self, events: WindowActivity? = nil,
    now: ContinuousClock.Instant = .now) throws -> String {
    guard complete, current.complete, now < expires, now < current.expires,
      id.utf8.elementsEqual(current.id.utf8), instance == current.instance,
      activity == current.activity, active == current.active, rows == current.rows,
      rows.count > 1, published.count == rows.count, current.published.count == rows.count,
      Set(published) == Set(rows.keys), Set(current.published) == Set(rows.keys),
      let owner = rows.values.first?.binding, owner.pid > 1, owner.launched > 0,
      Set(rows.values.map { $0.binding.element }).count == rows.count,
      Set(rows.values.compactMap { $0.catalogID }).count == rows.count
    else { throw Refusal.stale }
    try context.check(current.context)
    var focused: String?
    for (token, row) in rows {
      guard !row.readOnly, let focus = row.focus, focus.active == active,
        row.binding.pid == owner.pid, row.binding.launched == owner.launched,
        let number = row.catalogID, number != kCGNullWindowID, row.binding.number == number,
        events?.isStale(token, activity: activity) != true else { throw Refusal.stale }
      if focus.receiver {
        guard focused == nil else { throw Refusal.ambiguous }
        focused = token
      }
    }
    guard let focused else { throw Refusal.ambiguous }
    return try current.context.target(in: rows.mapValues { $0.binding.element }, reviewed: focused)
  }

  // Admission may yield the worker. Recheck membership without publishing
  // another catalog or changing the selection inside the dispatch fence.
  func checkMembers(_ roots: AXRootSources<Element>, catalog: [WindowLayer.Record],
    role: (Element) throws -> String?, space: (CGWindowID) -> WindowSpace) throws {
    let members = Array(rows.values)
    guard let pid = members.first?.binding.pid, roots.focused == context.receiver,
      roots.windows.count == members.count,
      Set(roots.windows) == Set(members.map { $0.binding.element }) else { throw Refusal.stale }
    let documents = try roots.documents { element in
      guard let value = try role(element), value != kAXSheetRole else { throw Refusal.stale }
      return value
    }
    let ids = Set(members.compactMap { $0.catalogID })
    guard documents.count == members.count, ids.count == members.count,
      WindowDiscovery.inventoryMatches(catalog.map { $0.0 }, pid: pid, associated: ids),
      try WindowLayer.metadata(catalog, pid: pid, associated: ids, space: space).isEmpty
    else { throw Refusal.stale }
    let matches = try WindowLayer.associations(catalog, pid: pid,
      peers: members.map { $0.state.bounds }, numbers: members.map { $0.binding.number })
    for (member, match) in zip(members, matches) {
      guard case .bound(let layer) = match, layer.id == member.catalogID else { throw Refusal.stale }
    }
  }
}

struct ShowPreflights<Front: Equatable, Element: Hashable> {
  typealias Sample = ShowSample<Front, Element>
  private var pending: (lease: String, operation: String, grant: Int, epoch: Int, sample: Sample)?
  // Retain only fingerprints after use. The connection operation ledger bounds
  // this set. A retired multi-window request must never become a single or reopen.
  private var reserved = Set<String>()

  mutating func retire() {
    // Never let a failed reply turn an old multi-window review into a
    // single-window request or an implicit reopen.
    pending = nil
  }

  mutating func record(_ call: MethodCall, lease: String, sample: Sample?) {
    retire()
    guard call.kind == .listWindows, reserved.insert(sha(Data(call.toolUseId.utf8))).inserted,
      let sample, sample.id.utf8.elementsEqual(call.toolUseId.utf8),
      sample.instance == call.params["appHandle"] as? String else { return }
    pending = (lease, call.operation, call.grant, call.epoch, sample)
  }

  // Consume before any fallible work, including for unrelated or rejected calls.
  mutating func take(_ call: MethodCall, lease: String) throws -> Sample? {
    defer { retire() }
    guard call.kind == .show, call.params["windowId"] == nil else { return nil }
    guard let pending else {
      guard !reserved.contains(sha(Data(call.toolUseId.utf8))) else { throw Refusal.stale }
      return nil
    }
    guard pending.lease == lease, pending.grant == call.grant, pending.epoch == call.epoch,
      UUID(uuidString: pending.operation) != UUID(uuidString: call.operation),
      pending.sample.id.utf8.elementsEqual(call.toolUseId.utf8),
      pending.sample.instance == call.params["appHandle"] as? String else { throw Refusal.stale }
    return pending.sample
  }
}

typealias NativeShowSample = ShowSample<NSRunningApplication, AXUIElement>

extension Desktop {
  func checkShowMembers(_ sample: NativeShowSample, deadline: ContinuousClock.Instant) throws {
    let budget = AXReadBudget(deadline: deadline)
    let root = AXUIElementCreateApplication(process.pid)
    let sources = try root.rootSources(budget: budget)
    try sample.checkMembers(sources, catalog: WindowLayer.catalog(pid: process.pid),
      role: { try $0.ownedRole(pid: self.process.pid, budget: budget) }, space: WindowSpace.read)
    guard windows.values.allSatisfy({ $0.window.numberIsCurrent }) else { throw Refusal.stale }
  }

  func showSample(_ context: ShowContext<NSRunningApplication, AXUIElement>) throws -> NativeShowSample {
    guard let snapshot = windowSnapshot, snapshot.instance == instance, windowStore.catalog.isEmpty,
      Set(snapshot.rows.keys) == Set(windows.keys),
      publishedWindows.count == windows.count else { throw Refusal.stale }
    let tokens = try publishedWindows.map { row in
      guard row["metadataOnly"] == nil else { throw Refusal.stale }
      return try row.string("windowId")
    }
    let rows = try snapshot.rows.mapValues { row in
      let identity = row.identity
      guard identity.window.owner.pid == process.pid, identity.window.owner.launched == process.launched
      else { throw Refusal.stale }
      return NativeShowSample.Row(binding: identity.window.binding, catalogID: identity.catalogID,
        state: row.state, focus: row.focus, readOnly: identity.window.readOnly)
    }
    return NativeShowSample(id: snapshot.id, instance: instance, expires: snapshot.expires,
      rows: rows, published: tokens, complete: snapshot.inventoryConsistent,
      active: context.front.processIdentifier == process.pid,
      activity: access.activity, context: context)
  }
}
