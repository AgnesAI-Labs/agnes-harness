// Random access in original AX order without growing a second contiguous
// buffer of ElementState values. A page and its wait baseline share the blocks.
struct SnapshotRows<Element>: RandomAccessCollection {
  private static var blockSize: Int { 256 }
  private var blocks = [[Element]]()
  private(set) var endIndex = 0
  let startIndex = 0
  // Allocated array slots. Referenced strings and AX objects are separate.
  private(set) var storageBytes = 0

  init() {}

  init<Source: RandomAccessCollection>(
    _ input: Source, limit: Int, project: (Source.Element) throws -> Element
  ) throws {
    guard (1...AXTraversal.maxElements).contains(limit), input.count <= limit else { throw Refusal.unavailable }
    let count = input.count
    let blockCount = (count + Self.blockSize - 1) / Self.blockSize
    let stride = MemoryLayout<Element>.stride
    let headers = MemoryLayout<[Element]>.stride
    guard count <= (Int.max - blockCount * headers) / stride else { throw Refusal.unavailable }
    blocks.reserveCapacity(blockCount)
    storageBytes = blocks.capacity * headers
    var offset = input.startIndex
    while endIndex < count {
      try Task.checkCancellation()
      let length = Swift.min(Self.blockSize, count - endIndex)
      var block = [Element]()
      block.reserveCapacity(length)
      guard block.capacity <= (Int.max - storageBytes) / stride else { throw Refusal.unavailable }
      storageBytes += block.capacity * stride
      for _ in 0..<length {
        block.append(try project(input[offset]))
        input.formIndex(after: &offset)
      }
      blocks.append(block)
      endIndex += length
    }
  }

  subscript(index: Int) -> Element {
    blocks[index / Self.blockSize][index % Self.blockSize]
  }
}
