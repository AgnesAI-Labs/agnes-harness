import AppKit

// Render every iconset scale before signing the helper bundle.
let output = URL(fileURLWithPath: CommandLine.arguments[1])
// Use the same artwork as Desktop's Dock icon, including its alpha mask.
guard let icon = NSImage(contentsOfFile: CommandLine.arguments[2]) else {
  fatalError("Cannot load Agnes artwork")
}
for pt in [16, 32, 128, 256, 512] {
  for scale in [1, 2] {
    let size = pt * scale
    let bitmap = NSBitmapImageRep(
      bitmapDataPlanes: nil, pixelsWide: size, pixelsHigh: size, bitsPerSample: 8,
      samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB,
      bytesPerRow: 0, bitsPerPixel: 0)!
    NSGraphicsContext.saveGraphicsState()
    NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: bitmap)
    NSGraphicsContext.current!.imageInterpolation = .high
    let side = CGFloat(size)
    icon.draw(in: NSRect(x: 0, y: 0, width: side, height: side))
    NSGraphicsContext.restoreGraphicsState()
    let name = "icon_\(pt)x\(pt)\(scale == 2 ? "@2x" : "").png"
    try bitmap.representation(using: .png, properties: [:])!.write(
      to: output.appendingPathComponent(name))
  }
}
