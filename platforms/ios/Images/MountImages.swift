import Foundation

extension MountBatch {
    var imageKeys: Set<UInt64> {
        Set(operations.compactMap { op in
            let key: UInt64?
            switch op {
            case let .create(_, _, props), let .update(_, props): key = props.image
            default: return nil
            }
            return key == 0 ? nil : key
        })
    }
}

extension DomportImages {
    static func prepare(_ batch: MountBatch, handle: UInt64) throws -> [UInt64: DomportImage] {
        var result: [UInt64: DomportImage] = [:]
        #if canImport(DomportImageCore)
        var remaining = 16_777_216
        for key in batch.imageKeys {
            guard let image = resolve(handle: handle, generation: batch.generation, key: key)
                else { throw MountError.malformed }
            remaining -= image.pixels.width * image.pixels.height
            guard remaining >= 0 else { throw MountError.malformed }
            result[key] = image
        }
        #else
        guard batch.imageKeys.isEmpty else { throw MountError.malformed }
        #endif
        return result
    }
}
