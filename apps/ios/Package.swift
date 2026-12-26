// swift-tools-version: 5.9
import PackageDescription

let package = Package(
    name: "MiraIOS",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(name: "MiraProtocol", targets: ["MiraProtocol"]),
        .library(name: "MiraStore", targets: ["MiraStore"]),
        .library(name: "MiraUI", targets: ["MiraUI"]),
    ],
    targets: [
        .target(
            name: "MiraProtocol",
            path: "Sources/MiraProtocol"
        ),
        .target(
            name: "MiraStore",
            dependencies: ["MiraProtocol"],
            path: "Sources/MiraStore"
        ),
        .target(
            name: "MiraUI",
            dependencies: ["MiraStore", "MiraProtocol"],
            path: "Sources/MiraUI"
        ),
        .testTarget(
            name: "MiraProtocolTests",
            dependencies: ["MiraProtocol", "MiraStore", "MiraUI"],
            path: "Tests/MiraProtocolTests"
        ),
    ]
)
