import Foundation

// The Mac's save of the sidebar layout, and the copy it shows while one is on its way (2026-12-08).
//
// The Mac saves the whole layout after each drag. The daemon used to save it as sent, so a team an agent made meanwhile
// (`conch agent teams new --under`, a template start, a fork) was dropped by a save built from the copy before it. Now
// the daemon raises the layout's revision on every change it keeps; a save names the revision it was built from
// (`base`), and the daemon merges it with what changed since (src/sidebar-groups.ts `rebaseAppSave`), answering with
// the merged layout. What matters here is that the next change is built from the newest layout the Mac has: the
// daemon's answer, or a layout it published later, never the copy the last save was built from.

/// What the Mac sends to save the layout (src/sidebar-groups.ts `decodeSidebarGroupsRequest`).
public struct SidebarLayoutSave: Encodable, Sendable {
    public let kind = "sidebar-groups"
    public let layout: SidebarLayout
    /// The revision of the published layout `layout` was worked out from.
    public let base: Int

    public init(_ layout: SidebarLayout) {
        self.layout = layout
        base = layout.rev
    }

    private enum CodingKeys: String, CodingKey { case kind, layout, base }
}

/// The layout the Mac's sidebar shows and builds the next change from: its own change while the daemon has it, else
/// the published one.
public struct SidebarLayoutDraft: Equatable, Sendable {
    /// A change shown before the daemon publishes it back, or the daemon's answer to its save.
    public private(set) var pending: SidebarLayout?

    public init() {}

    public func current(published: SidebarLayout?) -> SidebarLayout { pending ?? published ?? .empty }

    /// A change made, shown at once and being saved.
    public mutating func changed(to next: SidebarLayout) { pending = next }

    /// The daemon saved `next` and answered with the layout as it merged it: that is what the next change is built
    /// from, while `next` is still the one shown (a later change, already on its way, is left to its own answer).
    public mutating func saved(_ next: SidebarLayout, as merged: SidebarLayout?) {
        guard pending == next, let merged else { return }
        pending = merged
    }

    /// The daemon refused `next`: the published layout is shown again.
    public mutating func refused(_ next: SidebarLayout) {
        if pending == next { pending = nil }
    }

    /// The daemon published a layout: the list shows it, whatever was pending.
    public mutating func published() { pending = nil }
}
