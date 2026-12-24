// swift-tools-version: 5.10
import PackageDescription

let package = Package(
  name: "AGHComputerUse", platforms: [.macOS(.v14)],
  targets: [
    .target(name: "Transfer", path: "Transport"),
    .target(name: "CUADomain"),
    .target(name: "CUAProtocol", dependencies: ["CUADomain"]),
    .target(name: "CUATransport", dependencies: ["CUADomain", "CUAProtocol", "Transfer"]),
    .target(name: "CUARuntime", dependencies: ["CUADomain"]),
    .target(name: "CUAMacOS", dependencies: ["CUADomain"]),
    .target(name: "CUAPresentation", dependencies: ["CUADomain"]),
    .target(
      name: "CUAFeatures",
      dependencies: [
        "CUADomain", "CUAProtocol", "CUATransport", "CUARuntime", "CUAMacOS", "CUAPresentation", "Transfer",
      ],
      path: "Sources",
      exclude: [
        "AGHComputerUse", "CUADomain", "CUAProtocol", "CUATransport", "CUARuntime", "CUAMacOS", "CUAPresentation",
      ]),
    .executableTarget(name: "AGHComputerUse", dependencies: ["CUAFeatures"]),
    .testTarget(name: "DesktopRuntimeTests", dependencies: ["CUAFeatures", "Transfer"], path: "Tests")
  ]
)
