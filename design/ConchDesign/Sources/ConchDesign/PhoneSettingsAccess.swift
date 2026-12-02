import Foundation

/// What the phone may change, as the daemon publishes it with its settings (src/settings.ts `MAC_ONLY_SETTINGS`,
/// `MAC_ONLY_REQUESTS`), supplemented by a refusal from a newer daemon than the list it sent.
public struct PhoneSettingsAccess: Equatable, Sendable {
    private var macOnly: Set<String>
    private var macOnlyRequests: Set<String>

    public init(macOnlySettings: [String] = [], macOnlyRequests: [String] = []) {
        macOnly = Set(macOnlySettings)
        self.macOnlyRequests = Set(macOnlyRequests)
    }

    public func canEdit(_ key: String) -> Bool { !macOnly.contains(key) }

    public mutating func recordRefusal(key: String, code: String?) {
        if code == "mac-only-setting" { macOnly.insert(key) }
    }

    /// Whether the phone may send a request of this kind that writes: a plugin or MCP server's switch
    /// (`config-toggle`), say. Its reads (a toggle's preview) are open either way.
    public func canSend(_ kind: String) -> Bool { !macOnlyRequests.contains(kind) }

    public mutating func recordRefusal(kind: String, code: String?) {
        if code == "mac-only" { macOnlyRequests.insert(kind) }
    }
}
