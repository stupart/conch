import Foundation

/// When the Mac's session list scrolls itself, and to what (2026-12-16).
///
/// The user scrolled the sidebar and it jumped back. The daemon publishes its rows ordered by status (src/panel.ts
/// `buildPanelRows`), so a session starting or ending a turn moves a row, as does an agent coming or going under one;
/// with dozens of sessions that is every few seconds, and every one of those states scrolled the list back to the session
/// being looked at. With nothing picked, the list also chased whichever session was at work.
///
/// Now only an ask scrolls it: the user picking a session (a click, a jump, the palette, a notification), the row whose
/// Undo he was just offered, and `show` (the lagoon's panel on a session, conch's word on a row he is closing). Each ask
/// is taken once, as soon as the list draws where it lands: at once, or in the first update that draws it (a session
/// started from the app is picked before its row is published, a dismissed row reaches the Dismissed group a state
/// later). Anything published after that leaves the list where the user has it.
public struct SidebarScroll: Equatable, Sendable {
    /// What the list may be asked to bring into view.
    public enum Place: Hashable, Sendable {
        /// A session's row, or what the list draws for it while it is folded away.
        case session(String)
        /// A dismissed session's row in the Dismissed group, where its Undo is.
        case dismissed(String)
    }

    /// What the list holds, as far as its scrolling goes.
    public struct Moment: Equatable, Sendable {
        /// The session the user picked (a click, a jump, the palette, a notification); nil when none is.
        public var picked: String?
        /// The session the window shows: the pick, else the one at work (`WorkspaceFocus.viewed`).
        public var viewed: String?
        /// The session whose Undo is offered, just dismissed.
        public var undoing: String?
        /// The rows' ids in the order the daemon published them, the dismissed ones after.
        public var rows: [String]

        public init(picked: String?, viewed: String?, undoing: String?, rows: [String]) {
            self.picked = picked
            self.viewed = viewed
            self.undoing = undoing
            self.rows = rows
        }
    }

    private var last: Moment?
    /// What was asked for and is not drawn yet.
    public private(set) var waiting: Place?

    public init() {}

    /// The list drawn anew, with nothing of the user's scrolling to keep: it shows the session the window does, or the
    /// row whose Undo is offered.
    public mutating func appeared(_ moment: Moment, drawn: (Place) -> String?) -> String? {
        last = moment
        waiting = moment.undoing.map(Place.dismissed) ?? moment.viewed.map(Place.session)
        return land(drawn)
    }

    /// After an update: where to scroll, once, or nil to leave the list where the user scrolled it. A new pick or Undo
    /// asks; letting one go drops what it asked; rows moving, coming and going, and the work moving between sessions
    /// ask nothing. `drawn`: where the list draws a place now, nil while it draws it nowhere.
    public mutating func update(to moment: Moment, drawn: (Place) -> String?) -> String? {
        let before = last
        last = moment
        if moment.picked != before?.picked {
            if let picked = moment.picked {
                waiting = .session(picked)
            } else if case .session = waiting {
                waiting = nil
            }
        }
        // After the pick: a dismiss that also lets the pick go brings the Undo into view.
        if moment.undoing != before?.undoing {
            if let undoing = moment.undoing {
                waiting = .dismissed(undoing)
            } else if case .dismissed = waiting {
                waiting = nil
            }
        }
        return land(drawn)
    }

    /// A deliberate ask to show a session: the lagoon's panel on it, or conch's word on its row.
    public mutating func show(_ session: String, drawn: (Place) -> String?) -> String? {
        waiting = .session(session)
        return land(drawn)
    }

    private mutating func land(_ drawn: (Place) -> String?) -> String? {
        guard let waiting, let target = drawn(waiting) else { return nil }
        self.waiting = nil
        return target
    }
}
