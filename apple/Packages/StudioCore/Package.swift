// swift-tools-version: 6.2
import PackageDescription

let package = Package(
    name: "StudioCore",
    defaultLocalization: "ko",
    platforms: [.iOS(.v26), .macOS(.v26)],
    products: [.library(name: "StudioCore", targets: ["StudioCore"])],
    targets: [
        .target(name: "StudioCore"),
        .testTarget(name: "StudioCoreTests", dependencies: ["StudioCore"]),
    ]
)
