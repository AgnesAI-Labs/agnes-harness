import AppKit

// Render every iconset scale before signing the helper bundle.
let output = URL(fileURLWithPath: CommandLine.arguments[1])
for pt in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let size = pt * scale
    let bitmap = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
      samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
      bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    let cg = NSGraphicsContext.current!.cgContext
    let factor = CGFloat(size) / 128
    cg.scaleBy(x: factor, y: factor)
    let tile = NSBezierPath(
      roundedRect: NSRect(x: 10, y: 10, width: 108, height: 108),
      xRadius: 26, yRadius: 26)
    cg.setShadow(
      offset: CGSize(width: 0, height: -2), blur: 4,
      color: NSColor.black.withAlphaComponent(0.23).cgColor)
    NSColor.white.setFill()
    tile.fill()
    cg.setShadow(offset: .zero, blur: 0, color: nil)
    NSGradient(
      starting: NSColor(srgbRed: 0.28, green: 0.33, blue: 0.85, alpha: 1),
      ending: NSColor(srgbRed: 0.16, green: 0.2, blue: 0.63, alpha: 1))!
      .draw(in: tile, angle: -65)
    cg.setLineCap(.round)
    cg.setLineJoin(.round)
    cg.setLineWidth(6)
    cg.setStrokeColor(NSColor(srgbRed: 0.47, green: 0.94, blue: 1, alpha: 1).cgColor)
    for (a, b) in [
      (CGPoint(x: 26, y: 80), CGPoint(x: 36, y: 80)),
      (CGPoint(x: 47, y: 101), CGPoint(x: 47, y: 91)),
      (CGPoint(x: 31, y: 96), CGPoint(x: 39, y: 88)),
    ] {
      cg.move(to: a)
      cg.addLine(to: b)
    }
    cg.strokePath()
    cg.setStrokeColor(NSColor.white.cgColor)
    cg.setFillColor(NSColor.white.cgColor)
    cg.move(to: CGPoint(x: 48, y: 79))
    for (x, y) in [(99, 59), (77, 54), (91, 37), (83, 30), (68, 48), (61, 29)] {
      cg.addLine(to: CGPoint(x: x, y: y))
    }
    cg.closePath()
    cg.drawPath(using: .fillStroke)
    NSGraphicsContext.restoreGraphicsState()
    let name = "icon_\(pt)x\(pt)\(scale == 2 ? "@2x" : "").png"
    try bitmap.representation(using: .png, properties: [:])!.write(
      to: output.appendingPathComponent(name))
  }
}
