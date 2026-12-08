import Foundation

// The Mac's save of the sidebar layout, and the copy it shows while one is on its way (2026-12-08).
//
// The Mac saves the whole layout after each drag. The daemon used to save it as sent, so a team an agent made meanwhile
// (`conch agent teams new --under`, a template start, a fork) was dropped by a save built from the copy before it. Now
// the daemon raises the layout's revision on every change it keeps; a save names the revision it was built from
// (`base`), and the daemon merges it with what changed since (src/sidebar-groups.ts `rebaseAppSave`), answering with
// the merged layout.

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

/// The layout the Mac's sidebar shows, and its saves: one on its way at a time.
///
/// Two saves built on the same copy name the same `base`, and the daemon reads anything the second puts back as it was
/// at that base as untouched (the user drags a session to B and straight back to A: it stayed in B). So while a save is
/// on its way, a change is shown at once and kept as a change (`Change`, made again on whatever layout it is given);
/// when the answer comes, the next save is those changes made on the merged layout, naming its revision. A refused
/// save's changes are lost and it says why (`refusal`); what was queued behind it is made on the layout that stands.
public struct SidebarLayoutSaves {
    /// A change, as a rule for any layout: the session moved, the team nested, made again on the layout it is given.
    public typealias Change = (SidebarLayout) -> SidebarLayout?

    /// What the sidebar shows while it differs from the published layout: the user's changes, or the daemon's answer.
    private var local: SidebarLayout?
    /// The layout on its way to the daemon, at most one.
    public private(set) var sending: SidebarLayout?
    /// The changes made since it went, in order.
    private var queued: [Change] = []
    /// Why the last save was refused, said in the sidebar until the next change.
    public private(set) var refusal: String?
    /// The newest layout the daemon published that this was told of: an answer older than it is built on it instead.
    private var newest: SidebarLayout?

    public init() {}

    public func current(published: SidebarLayout?) -> SidebarLayout { local ?? published ?? .empty }

    /// A change, shown at once. The layout to send now, or nil: it changes nothing, or a save is on its way and it goes
    /// in the next.
    public mutating func change(_ change: @escaping Change, published: SidebarLayout?) -> SidebarLayout? {
        remember(published)
        let shown = current(published: published)
        guard let next = change(shown), next != shown else { return nil }
        local = next
        refusal = nil
        if sending != nil {
            queued.append(change)
            return nil
        }
        sending = next
        return next
    }

    /// The save on its way was saved, and the daemon answered with the layout as it merged it (`merged`; none from a
    /// daemon that saved it as sent). The layout to send next: the queued changes made on it, or on a layout published
    /// since that is newer.
    public mutating func saved(as merged: SidebarLayout?, published: SidebarLayout? = nil) -> SidebarLayout? {
        guard let sent = sending else { return nil }
        return resume(on: merged ?? sent, published: published)
    }

    /// The save on its way was refused, and why. Its changes are lost; the queued ones are made on the layout that stands
    /// (`standing`, which the daemon may send with a refusal, else the published one), and that is the layout to send.
    public mutating func refused(_ why: String, standing: SidebarLayout?, published: SidebarLayout? = nil) -> SidebarLayout? {
        guard sending != nil else { return nil }
        refusal = why
        remember(published)
        return resume(on: standing ?? newest ?? .empty, published: published)
    }

    private mutating func resume(on answer: SidebarLayout, published given: SidebarLayout?) -> SidebarLayout? {
        remember(given)
        let published = newest
        var base = answer
        if let published, published.rev > base.rev { base = published }
        var next = base
        for change in queued { next = change(next) ?? next }
        queued = []
        if next != base {
            local = next
            sending = next
            return next
        }
        sending = nil
        local = published.map { $0.rev >= base.rev } == true ? nil : base
        return nil
    }

    /// The daemon published a layout: shown, unless a save is on its way (its answer is built on) or what is shown is
    /// newer than it.
    public mutating func published(_ layout: SidebarLayout?) {
        remember(layout)
        guard sending == nil, let local else { return }
        if (layout?.rev ?? -1) >= local.rev { self.local = nil }
    }

    private mutating func remember(_ published: SidebarLayout?) {
        guard let published, published.rev >= (newest?.rev ?? -1) else { return }
        newest = published
    }

    /// The refusal said long enough.
    public mutating func forget(_ refusal: String) {
        if self.refusal == refusal { self.refusal = nil }
    }
}
