import Foundation

/// What a decode or a parse is remembered in, by key, each at a cost (bytes, or what stands for them): a picture decoded
/// for a row (`ConchImage`), a video's poster (`VideoPoster`), a reply's markdown laid out (`MarkdownPieceCache`).
///
/// The app's are NSCaches: bounded, and the system's to empty under memory pressure at any moment, after which a row
/// drawn again decodes again. That is right for the app and wrong for a test, which asks for what it has just remembered
/// and must find it. The tests asked the app's own: on 2026-12-02 the swift stage failed twice in its picture and poster
/// caching tests, only under a gate's load (two app builds beside it, the Mac's memory at its warning level), never alone.
/// A test makes its own (`init()`), which keeps everything it is given and which nothing else reads, empties or counts.
public final class Remembered<Key: AnyObject & Hashable, Value>: @unchecked Sendable {
    private final class Box {
        let value: Value
        init(_ value: Value) { self.value = value }
    }

    private let cache: NSCache<Key, Box>?
    private let lock = NSLock()
    private var kept: [Key: Value] = [:]

    /// The app's: no more than `costLimit` in all (and `countLimit` things, when it is more than 0), let go under pressure.
    init(costLimit: Int, countLimit: Int = 0) {
        let cache = NSCache<Key, Box>()
        cache.totalCostLimit = costLimit
        cache.countLimit = countLimit
        self.cache = cache
    }

    /// A test's own: everything it is given, kept for as long as the test holds it.
    init() {
        cache = nil
    }

    subscript(key: Key) -> Value? {
        if let cache { return cache.object(forKey: key)?.value }
        lock.lock()
        defer { lock.unlock() }
        return kept[key]
    }

    func remember(_ value: Value, for key: Key, cost: Int) {
        if let cache {
            cache.setObject(Box(value), forKey: key, cost: cost)
            return
        }
        lock.lock()
        defer { lock.unlock() }
        kept[key] = value
    }
}
