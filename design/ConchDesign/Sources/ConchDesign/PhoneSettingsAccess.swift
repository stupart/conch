import Foundation

/// Authority published by the daemon, supplemented by a refusal from a newer daemon.
public struct PhoneSettingsAccess: Equatable, Sendable {
    private var macOnly: Set<String>

    public init(macOnlySettings: [String] = []) {
        macOnly = Set(macOnlySettings)
    }

    public func canEdit(_ key: String) -> Bool { !macOnly.contains(key) }

    public mutating func recordRefusal(key: String, code: String?) {
        if code == "mac-only-setting" { macOnly.insert(key) }
    }
}
