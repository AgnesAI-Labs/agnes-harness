import AppKit
import os

// The signed method authorizes a screenshot or a pixel wait. A paired
// terminal session can inspect controls, but cannot read arbitrary pixels.
enum PixelAccess {
  case desktop, sample

  init(authorizedDesktop: Bool, ownedSample: Bool) throws {
    if ownedSample { self = .sample }
    else if authorizedDesktop { self = .desktop }
    else { throw Refusal.forbidden }
  }
}

// All Desktop sessions in this device owner share one rolling hour.
final class PixelBudget: Sendable {
  // Host persists the configured rolling limit. The shared Helper enforces
  // the device ceiling independently, even across Host connections.
  static let shared = PixelBudget(hourlyLimit: 1200)
  enum Kind: Sendable { case screenshot, wait }
  private let hourlyLimit: Int
  private struct Hour {
    var screenshots = [ContinuousClock.Instant]()
    var samples = [ContinuousClock.Instant]()
  }
  private let captures = OSAllocatedUnfairLock(initialState: Hour())
  private let sampleLimit: Int

  // One explicit baseline per two samples allowed by WindowWait.run.
  // Only the native owner can tune this split. Screenshots can use idle capacity.
  init(hourlyLimit: Int = 120, screenshotReserve: Int = 40) {
    self.hourlyLimit = min(1200, max(0, hourlyLimit))
    sampleLimit = (1...120).contains(screenshotReserve)
      ? min(self.hourlyLimit, 120 - screenshotReserve) : 0
  }

  func reserve(_ kind: Kind = .screenshot, now: ContinuousClock.Instant? = nil) throws {
    try captures.withLock { entries in
      try Task.checkCancellation()
      let instant = now ?? .now
      let cutoff = instant - .seconds(3600)
      entries.screenshots.removeAll { $0 <= cutoff }
      entries.samples.removeAll { $0 <= cutoff }
      guard entries.screenshots.count + entries.samples.count < hourlyLimit else { throw CaptureLimit() }
      switch kind {
      case .screenshot:
        entries.screenshots.append(instant)
      case .wait:
        guard entries.samples.count < sampleLimit else { throw CaptureLimit() }
        entries.samples.append(instant)
      }
    }
  }

  // Charge the attempt once, before it can touch the provider. Never refund
  // a late or discarded frame. No callback runs under the accounting lock.
  func capture<T>(_ kind: Kind, check: () throws -> Void, _ read: () throws -> T) throws -> T {
    try check()
    try reserve(kind)
    let result = try read()
    try Task.checkCancellation()
    try check()
    try Task.checkCancellation()
    return result
  }
}

extension Desktop {
  func screenshotFrame(
    _ identity: WindowIdentity, nodes: [ElementState], maxEdge: Int = 1456,
    kind: PixelBudget.Kind = .screenshot, check: @escaping () throws -> Void
  ) throws -> (Frame, PixelInspection?) {
    // The initial privacy scan and final checks share the frame's deadline.
    let deadline = DispatchTime.now() + .seconds(5)
    func validate() throws {
      try Task.checkCancellation()
      try check()
      guard DispatchTime.now() < deadline else { throw Refusal.unavailable }
    }
    let access = try PixelAccess(authorizedDesktop: authorizedDesktop, ownedSample: ownedSample)
    try validate()
    guard CGPreflightScreenCaptureAccess() else { throw Refusal.forbidden }
    return try pixelBudget.capture(kind, check: validate) {
      try inspectedFrame(identity, nodes: nodes, maxEdge: maxEdge, access: access, kind: kind,
        deadline: deadline, check: validate)
    }
  }

  private func inspectedFrame(
    _ identity: WindowIdentity, nodes: [ElementState], maxEdge: Int, access: PixelAccess, kind: PixelBudget.Kind,
    deadline: DispatchTime, check: @escaping () throws -> Void
  ) throws -> (Frame, PixelInspection?) {
    let source: CaptureSource
    let inspection: PixelInspection?
    switch access {
    case .desktop:
      guard identity.captureCurrent else { throw Refusal.stale }
      inspection = nil
      source = .full(identity)
    case .sample:
      // The isolated sample contains exactly one non-sensitive checkbox.
      // No text, window decorations or other pixels may leave this process.
      let boxes = nodes.filter { $0.control.role == kAXCheckBoxRole }
      guard boxes.count == 1, let rect = boxes[0].frame, identity.rect.contains(rect),
        rect.width <= 190, rect.height <= 36,
        !nodes.contains(where: {
          $0.control.role == kAXTextAreaRole && ($0.frame?.intersects(rect) ?? true)
        })
      else { throw Refusal.forbidden }
      inspection = nil
      source = .sample(reveal: rect)
    }
    try check()
    // Pixel waits compare a local digest with the delivered screenshot. Using the
    // smaller history budget here would resize an unchanged frame and reject it.
    let maxBytes = kind == .wait ? WindowScreenshotTarget.pngLimit : 128 * 1024
    var frame = try identity.window.captureBlocking(
      maxEdge: maxEdge, policy: source, numbered: false, thumbnail: false,
      maxBytes: maxBytes, deadline: deadline, check: check)
    try identity.check()
    for node in nodes {
      try check()
      try node.validate()
    }
    try check()
    guard Frame.fresh(frame.captured), frame.bounds == identity.rect,
      CGPreflightScreenCaptureAccess() else { throw Refusal.stale }
    switch source {
    case .authorized, .full:
      // Observation assembly and focus checks may run after the last encoder
      // check. Reverify immediately before publishing screenshots or history.
      let captured = frame.captured
      frame.verifyPrivacy = {
        try source.verify {
          try check()
          guard Frame.fresh(captured) else { throw Refusal.stale }
        }
        try check()
        guard Frame.fresh(captured) else { throw Refusal.stale }
      }
    case .sample:
      break
    }
    return (frame, inspection)
  }
}

struct PixelControl: Equatable {
  let role: String
  let subrole: String?
  let frame: CGRect
  let label: String
  let value: String?
  // Retain all alternate AX strings so a title never hides a sensitive hint,
  // and a change in a secondary attribute invalidates the inspected frame.
  var metadata: [String?] = []
  var parent: Int?

  var containsSensitiveContent: Bool {
    ([label, value] + metadata).compactMap { $0 }.contains(where: Self.sensitive)
  }

  static func sensitive(_ text: String) -> Bool {
    let folded = text.precomposedStringWithCompatibilityMapping
      .folding(options: [.diacriticInsensitive, .widthInsensitive, .caseInsensitive],
               locale: Locale(identifier: "en_US_POSIX")).lowercased()
    let words = folded.split { !$0.isLetter && !$0.isNumber }
    if words.contains(where: { ["pin", "mfa", "sso", "totp", "oauth", "bearer", "cvv", "cvc", "pwd"].contains($0) }) {
      return true
    }
    let normalized = words.joined()
    return [
      "password", "passcode", "login", "signin", "verification", "onetime", "authentication",
      "securitycode", "qrcode", "keychain", "systemsettings", "permission", "authorize",
      "passkey", "secret", "token", "otp", "2fa", "captcha", "creditcard", "securitykey",
      "logon", "signon", "passphrase", "credential", "authenticate", "authenticator",
      "authorization", "authorisation", "multifactor", "twofactor", "twostep", "securitypin",
      "pincode", "authcode", "accesscode", "recoverycode", "backupcode", "recoveryphrase",
      "seedphrase", "privatekey", "apikey", "accesskey", "signingkey", "encryptionkey",
      "recoverykey", "keypair", "sshkey", "secretkey", "sessioncookie", "systempreferences",
      "密钥", "密鑰", "秘钥", "私钥", "私鑰", "口令", "凭据", "憑證", "通行码", "通行密钥",
      "助记词", "恢复码", "备份码", "动态码", "安全码", "令牌", "双重验证", "身份验证",
      "密碼", "登入", "驗證", "認證", "系統設定", "二維碼", "密码", "登录", "验证码", "验证", "认证", "二维码", "扫码", "授权", "系统设置",
    ].contains { normalized.contains($0) }
  }

  struct Region: Equatable {
    let index: Int
    let rect: CGRect
  }

  // Begin fully covered. Only standard control interiors can open a region.
  // Keep document values, captions, title bar and decorations under the mask.
  static func regions(_ nodes: [PixelControl], in bounds: CGRect) throws -> [Region] {
    guard nodes.count <= nodeLimit, let root = nodes.first, root.parent == nil, root.role == kAXWindowRole,
      root.subrole == kAXStandardWindowSubrole, root.frame == bounds,
      !root.containsSensitiveContent, bounds.isFiniteRect, !bounds.isEmpty
    else { throw Refusal.forbidden }
    var regions = [Region]()
    var occupied = [(Int, CGRect)]()
    for (index, node) in nodes.enumerated().dropFirst() {
      let rect = node.frame
      if let parent = node.parent {
        guard (0..<index).contains(parent) else { throw Refusal.forbidden }
      }
      guard rect.isFiniteRect, !rect.isEmpty, bounds.contains(rect),
        !node.containsSensitiveContent,
        node.subrole != kAXSecureTextFieldSubrole
      else { throw Refusal.forbidden }
      var visible: CGRect?
      switch node.role {
      case kAXGroupRole, kAXScrollAreaRole:
        try demand(node.subrole == nil && node.value == nil)
      case kAXButtonRole:
        if let subrole = node.subrole {
          try demand(
            [
              kAXCloseButtonSubrole, kAXMinimizeButtonSubrole, kAXZoomButtonSubrole,
              kAXFullScreenButtonSubrole,
            ].contains(subrole))
        } else {
          try demand(!node.label.isEmpty && node.value == nil)
          visible = rect
        }
      case kAXStaticTextRole, kAXScrollBarRole:
        try demand(node.subrole == nil)
      case kAXCheckBoxRole, kAXRadioButtonRole:
        try demand(
          node.subrole == nil && ["0", "1"].contains(node.value ?? "")
            && (10...40).contains(rect.height) && rect.width >= rect.height)
        let side = min(16, rect.height)
        visible = CGRect(x: rect.minX, y: rect.midY - side / 2, width: side, height: side)
      case kAXValueIndicatorRole:
        // AppKit exposes the slider thumb as a child. Keep its metadata in
        // both inspections, but never authorize a separate pixel region.
        guard let parent = node.parent,
          nodes[parent].role == kAXSliderRole, nodes[parent].frame.contains(rect),
          node.subrole == nil, Double(node.value ?? "")?.isFinite == true
        else { throw Refusal.forbidden }
        continue
      case kAXSliderRole:
        try demand(node.subrole == nil && Double(node.value ?? "")?.isFinite == true)
        visible = rect
      case kAXTextAreaRole, kAXTextFieldRole:
        try demand(node.subrole == nil && node.value != nil)
        if node.value == "" { visible = rect }
      default: throw Refusal.forbidden
      }
      occupied.append((index, rect))
      if let visible { regions.append(Region(index: index, rect: visible)) }
    }
    try demand(!regions.isEmpty)
    for region in regions {
      // A container can overlap its own control. An unrelated container
      // may draw over that same area even if it reports no value.
      var ancestors = Set<Int>()
      var parent = nodes[region.index].parent
      while let index = parent {
        guard nodes[index].frame.contains(region.rect) else { throw Refusal.forbidden }
        ancestors.insert(index)
        parent = nodes[index].parent
      }
      try demand(
        !occupied.contains { index, rect in
          if index == region.index || !rect.intersects(nodes[region.index].frame) { return false }
          return !ancestors.contains(index) || ![kAXGroupRole, kAXScrollAreaRole].contains(nodes[index].role)
        })
    }
    return regions
  }

  static let nodeLimit = 500
}

// Privacy traversal is all-or-nothing. Ordinary state reads may omit branches
// or secure controls and must never be used to complete a pixel inspection.
struct PixelScan<Node: Hashable> {
  private let nodes: [Node]
  let facts: [PixelControl]
  let regions: [PixelControl.Region]

  init(root: Node, bounds: CGRect, now: () -> ContinuousClock.Instant = { .now },
    check: () throws -> Void, read: (Node, Node?, Int, Int) throws -> (PixelControl, [Node])) throws
  {
    let deadline = now() + .seconds(2)
    func validate() throws {
      try Task.checkCancellation()
      try check()
      guard now() < deadline else { throw Refusal.unavailable }
    }
    var queue: [(node: Node, depth: Int, parent: Int?)] = [(root, 0, nil)]
    var seen = Set<Node>()
    var facts = [PixelControl]()
    while facts.count < queue.count {
      try validate()
      let index = facts.count
      let (node, depth, parent) = queue[index]
      guard depth <= 12, seen.insert(node).inserted else { throw Refusal.unavailable }
      let remaining = depth == 12 ? 0 : PixelControl.nodeLimit - queue.count
      var (fact, children) = try read(node, parent.map { queue[$0].node }, depth, remaining)
      guard children.count <= remaining else { throw Refusal.unavailable }
      fact.parent = parent
      try demand(!fact.containsSensitiveContent)
      facts.append(fact)
      queue += children.map { ($0, depth + 1, index) }
    }
    try validate()
    regions = try PixelControl.regions(facts, in: bounds)
    nodes = queue.map(\.node)
    self.facts = facts
    try validate()
  }

  func verify(_ other: Self) throws {
    guard nodes == other.nodes, facts == other.facts, regions == other.regions
    else { throw Refusal.stale }
  }

  // Only a known leaf may omit AXChildren. A contradictory count or a
  // failed read could hide a secure field, even below a standard button.
  static func children(role: String, remaining: Int, count: () throws -> (AXError, Int),
    read: (Int) throws -> (AXError, [Node]?)) throws -> [Node]
  {
    let (result, size) = try count()
    if result != .attributeUnsupported { try requireAXSuccess(result) }
    guard size >= 0, size <= remaining, result == .success || size == 0
    else { throw Refusal.unavailable }
    // A full AXChildren copy can allocate an arbitrary tree before we reject it.
    // Bound the slice even when probing an empty or unsupported leaf.
    let (status, values) = try read(max(1, size))
    let children = try axValue((status, values))
    if let children {
      try requireAXSuccess(result)
      guard children.count == size else { throw Refusal.unavailable }
    } else {
      guard values == nil, size == 0,
        ![kAXWindowRole, kAXGroupRole, kAXScrollAreaRole].contains(role),
        result == .success || status == .attributeUnsupported
      else { throw Refusal.unavailable }
    }
    let (after, current) = try count()
    if after != .attributeUnsupported { try requireAXSuccess(after) }
    guard after == result, current == size else { throw Refusal.stale }
    return children ?? []
  }
}

extension AXUIElement {
  fileprivate func pixelChildren(_ role: String, remaining: Int, budget: AXReadBudget) throws -> [AXUIElement] {
    let name = kAXChildrenAttribute as CFString
    func prepare() throws {
      try requireAXSuccess(AXUIElementSetMessagingTimeout(self, budget.timeout()))
      try budget.checkDeadline()
    }
    return try PixelScan<AXUIElement>.children(role: role, remaining: remaining, count: {
      try prepare()
      var count = 0
      let result = AXUIElementGetAttributeValueCount(self, name, &count)
      return (result, count)
    }) { limit in
      try prepare()
      var raw: CFArray?
      let status = AXUIElementCopyAttributeValues(self, name, 0, limit, &raw)
      if let raw {
        guard status == .success, CFArrayGetCount(raw) <= limit else { throw Refusal.unavailable }
      }
      return (status, raw as? [AXUIElement])
    }
  }

  fileprivate func pixelString(_ name: String, budget: AXReadBudget) throws -> String? {
    guard let raw = try checkedRead(name, budget: budget) else { return nil }
    if let number = raw as? NSNumber, name == kAXValueAttribute { return number.stringValue }
    guard let text = raw as? String, text.utf8.count <= 512 else { throw Refusal.forbidden }
    return text
  }
}

struct PixelInspection {
  let controls: [Control]
  private let scan: PixelScan<AXUIElement>
  var facts: [PixelControl] { scan.facts }
  var regions: [PixelControl.Region] { scan.regions }

  func verify(_ other: Self) throws {
    try scan.verify(other.scan)
  }

  init(_ identity: WindowIdentity, check: () throws -> Void) throws {
    let window = identity.window
    let deadline = ContinuousClock.now + .seconds(2)
    func validate() throws {
      try check()
      guard ContinuousClock.now < deadline else { throw Refusal.unavailable }
    }
    try check()
    try identity.check()
    let budget = AXReadBudget(deadline: deadline)
    var controls = [Control]()
    scan = try PixelScan(root: window.ax, bounds: identity.rect, check: validate) { node, parent, depth, remaining in
      func string(_ name: String) throws -> String? {
        try node.pixelString(name, budget: budget)
      }
      guard node.belongs(to: window.owner.pid),
        let role = try string(kAXRoleAttribute),
        try depth == 0 || node.checkedElement(kAXWindowAttribute, budget: budget) == window.ax,
        let frame = node.bounds
      else { throw Refusal.unavailable }
      let subrole = try string(kAXSubroleAttribute)
      guard subrole != kAXSecureTextFieldSubrole,
        [
          kAXWindowRole, kAXGroupRole, kAXScrollAreaRole, kAXCheckBoxRole, kAXButtonRole,
          kAXTextAreaRole, kAXStaticTextRole, kAXScrollBarRole, kAXTextFieldRole,
          kAXRadioButtonRole, kAXSliderRole, kAXValueIndicatorRole,
        ].contains(role)
      else { throw Refusal.forbidden }
      if let parent, try node.checkedElement(kAXParentAttribute, budget: budget) != parent {
        throw Refusal.forbidden
      }
      try validate()
      let title = try string(kAXTitleAttribute)
      let description = try string(kAXDescriptionAttribute)
      let metadata = try [
        description, string(kAXHelpAttribute), string(kAXIdentifierAttribute),
        string(kAXPlaceholderValueAttribute),
      ]
      let control = Control(window: window, node: node, role: role, depth: depth)
      var value = try string(kAXValueAttribute)
      if role == kAXTextAreaRole && value == nil && control.textAreaValue == "" { value = "" }
      let fact = PixelControl(
        role: role, subrole: subrole, frame: frame,
        label: title ?? description ?? "", value: value, metadata: metadata)
      try validate()
      controls.append(control)
      return (fact, try node.pixelChildren(role, remaining: remaining, budget: budget))
    }
    try identity.check()
    try validate()
    guard scan.facts.first?.label == identity.title else { throw Refusal.stale }
    self.controls = controls
  }
}
