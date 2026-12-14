import Foundation
import CoreText
import CoreGraphics

/// Each document thread owns its font registries. A mounted view gets an
/// immutable font object. There is no process-wide CoreText registration.
enum DomportWebFonts {
    private static let key = "dev.domport.text.web-fonts"
    private final class Registry {
        var scopes: [UInt32: [String: CGFont]] = [:]
    }
    private static var local: Registry? {
        Thread.current.threadDictionary[key] as? Registry
    }
    static func install(scope: UInt32, family: String, data: Data) -> Bool {
        guard scope != 0, !family.isEmpty, family.utf8.count <= 4096,
              (12...(8 << 20)).contains(data.count),
              let provider = CGDataProvider(data: data as CFData),
              let font = CGFont(provider), font.numberOfGlyphs != 0 else { return false }
        let store = local ?? Registry()
        let name = family.lowercased()
        guard store.scopes[scope]?[name] != nil || (store.scopes[scope]?.count ?? 0) < 128 else { return false }
        store.scopes[scope, default: [:]][name] = font
        Thread.current.threadDictionary[key] = store
        return true
    }

    static func font(scope: UInt32, family: String, size: CGFloat) -> CTFont? {
        guard scope != 0, size.isFinite, size > 0,
              let font = local?.scopes[scope]?[family.lowercased()] else { return nil }
        return CTFontCreateWithGraphicsFont(font, size, nil, nil)
    }

    static func release(scope: UInt32) {
        guard let store = local else { return }
        store.scopes[scope] = nil
        if store.scopes.isEmpty { Thread.current.threadDictionary.removeObject(forKey: key) }
    }
}
