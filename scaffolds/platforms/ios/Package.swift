// swift-tools-version: 6.0
import PackageDescription

let package = Package(
    name: "Domport",
    platforms: [.iOS(.v16)],
    products: [.library(name: "Domport", targets: ["Domport"])],
    targets: [
        .target(name: "Domport", path: "Host"),
        .testTarget(name: "DomportTests", dependencies: ["Domport"], path: "HostTests")
    ]
)
