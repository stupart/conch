import Foundation

/// Blueprint's "this is us" mark (2026-12-04): one cookie, `bp_ours` on `.blueprintstudio.ai`, that Blueprint's server
/// gives a browser signed in to Asset Generator as Tyler or Nick, so blueprintstudio.ai and tools.blueprintstudio.ai leave
/// their own visits out of analytics and replays. conch's Default profile is signed in and has it; any other profile
/// starts with an empty cookie store, and to the sites it would be a new customer. So when the Workbench opens a
/// profile's store, it takes the Default profile's mark if it has none of its own (`toCopy`): only that cookie, as it is.
///
/// Its value is the server's and is never made, changed, read for anything, logged or shown here.
public enum OursMark {
    public static let name = "bp_ours"
    public static let domain = "blueprintstudio.ai"

    /// The Default profile's mark, to set in another profile's store, or nil: none in Default (or only an expired one),
    /// or the other profile already has one that is still good.
    public static func toCopy(from defaults: [HTTPCookie], into existing: [HTTPCookie], now: Date = Date()) -> HTTPCookie? {
        guard !existing.contains(where: { isMark($0, now: now) }) else { return nil }
        return defaults.first { isMark($0, now: now) }
    }

    /// Blueprint's mark, unexpired: by name and domain only, never by value.
    static func isMark(_ cookie: HTTPCookie, now: Date) -> Bool {
        guard cookie.name == name else { return false }
        let host = cookie.domain.hasPrefix(".") ? String(cookie.domain.dropFirst()) : cookie.domain
        guard host == domain else { return false }
        return cookie.expiresDate.map { $0 > now } ?? true
    }
}
