import Foundation

/// The conversations the phone has open, newest on top, and so the one on screen: a session pushed over another covers
/// it, and going back uncovers it. Each screen answers for itself by a key of its own, in whatever order SwiftUI tells
/// the two of them they came and went, so neither can clear or replace what the other said.
public struct ShownSessions: Equatable, Sendable {
    private var open: [(key: UUID, session: String)] = []

    public init() {}

    /// The session on screen: the last one opened that is still open.
    public var current: String? { open.last?.session }

    /// The screen `key` shows `session`. Said again, it keeps its place: a covered screen is not brought to the top.
    public mutating func show(_ session: String, key: UUID) {
        if let index = open.firstIndex(where: { $0.key == key }) {
            open[index].session = session
        } else {
            open.append((key, session))
        }
    }

    /// The screen `key` is gone, or the app is in the background.
    public mutating func hide(key: UUID) {
        open.removeAll { $0.key == key }
    }

    public static func == (a: Self, b: Self) -> Bool {
        a.open.map(\.key) == b.open.map(\.key) && a.open.map(\.session) == b.open.map(\.session)
    }
}
