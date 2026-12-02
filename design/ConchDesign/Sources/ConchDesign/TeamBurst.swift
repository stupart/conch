import Foundation

/// How many sessions a team's resume or fork may start from the Mac without asking first (review of PR #663): above
/// `confirmAbove`, the user confirms the count; at or under it, the daemon's "it will start N" is enough. The chief's
/// resume is capped by the daemon instead (src/team-pause.ts `CHIEF_RESUME_MAX`).
public enum TeamBurst {
    public static let confirmAbove = 8

    public enum Action: String, Sendable { case resume = "Resume", fork = "Fork" }

    public static func needsConfirmation(_ count: Int) -> Bool { count > confirmAbove }

    /// The question asked before such a burst, "Resume 23 sessions of Blueprint?"; nil when none is asked.
    public static func question(_ action: Action, count: Int, team: String) -> String? {
        needsConfirmation(count) ? "\(action.rawValue) \(count) sessions of \(team)?" : nil
    }
}
