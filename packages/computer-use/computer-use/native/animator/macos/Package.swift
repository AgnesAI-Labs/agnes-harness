// swift-tools-version: 5.10
import PackageDescription

let package = Package(
  name: "AGHAnimator",
  platforms: [.macOS(.v14)],
  products: [
    .executable(name: "agh-cua-animator", targets: ["AGHAnimator"])
  ],
  targets: [
    .executableTarget(name: "AGHAnimator", path: "Sources/AGHAnimator"),
    .testTarget(name: "AGHAnimatorTests", dependencies: ["AGHAnimator"], path: "Tests/AGHAnimatorTests"),
  ]
)
