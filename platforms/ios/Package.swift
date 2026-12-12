// swift-tools-version: 6.0
import Foundation
import PackageDescription

// Each feature owns one source directory. A feature that has not landed cannot
// accidentally supply a successful implementation. Keep tests out of the SDK.
let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent()
func exists(_ relative: String) -> Bool {
    FileManager.default.fileExists(atPath: root.appendingPathComponent(relative).path)
}

let features = ["Host", "Runtime", "Extensions", "Text", "Images", "Scroll", "Editing",
                "Accessibility", "Remote", "AppSource", "Recovery"].filter(exists)
let tests = ["HostTests", "RuntimeTests", "ExtensionTests"].filter(exists)
let binary = "Runtime/DomportCore.xcframework"
let linked = exists(binary)
let package = Package(
    name: "Domport",
    platforms: [.iOS(.v16)],
    products: [.library(name: "Domport", targets: ["Domport"])],
    targets: [
        .target(name: "Domport",
                dependencies: linked ? ["DomportCore"] : [],
                path: ".", exclude: tests + (linked ? [binary] : []), sources: features),
        .testTarget(name: "DomportTests", dependencies: ["Domport"],
                    path: ".", exclude: features, sources: tests)
    ] + (linked ? [.binaryTarget(name: "DomportCore", path: binary)] : [])
)
