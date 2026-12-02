import Foundation

// Whether the installed conch.app is reviewed code (2026-12-02). scripts/build-app.sh installs a clean checkout at
// origin/main, and anything else only when the commit's short sha is typed at a terminal. Each build it makes carries a
// stamp in its Info.plist (scripts/embed-provenance.sh), and an unreviewed one says so in the window for as long as it
// is installed: one quiet line with nothing to dismiss, gone when a reviewed build replaces it. That catches honest
// mistakes and an unreviewed build made by an unmodified script, not deliberate forgery: a rewritten build-app.sh can
// stamp "reviewed", and an unreviewed branch can delete this line (build-app.sh `provenance_stamp`).

/// The window's line for an unreviewed build.
public struct UnreviewedBuild: Equatable, Sendable {
    /// The commit's first eight characters, or "unknown" when the build carries no stamp.
    public let commit: String
    /// The branch it was built from, or "unknown".
    public let branch: String
    /// The conch session the build ran under, when build-app.sh could tell (`ConchBuildStartedBy`).
    public let startedBy: String?
    /// False for a build with no stamp at all, which says nothing of where it came from.
    public let stamped: Bool

    public init(commit: String, branch: String, startedBy: String? = nil, stamped: Bool = true) {
        self.commit = commit
        self.branch = branch
        self.startedBy = startedBy
        self.stamped = stamped
    }

    public var text: String { "Unreviewed build \(commit) from \(branch)" }
}

public enum BuildProvenance {
    /// Said for a part the stamp doesn't give.
    public static let unknown = "unknown"

    /// What an app's Info.plist says about its build: nil for a reviewed one, the line for an unreviewed one.
    ///
    /// No stamp at all: a development build (`ConchDaemonSource` checkout, what build-app.sh and Xcode's Debug build make)
    /// is unreviewed, since every build build-app.sh makes now is stamped, so one without is a build made some other way
    /// or one whose stamp was taken out. A release (`ConchDaemonSource` bundled, scripts/build-release.sh) isn't made by
    /// build-app.sh, carries no stamp, and gets no line.
    public static func unreviewed(info: [String: Any]) -> UnreviewedBuild? {
        guard let reviewed = info["ConchBuildReviewed"] else {
            let source = (info["ConchDaemonSource"] as? String)?.lowercased()
            return source == "checkout" ? UnreviewedBuild(commit: unknown, branch: unknown, stamped: false) : nil
        }
        if (reviewed as? Bool) == true { return nil }
        let commit = text(info["ConchBuildCommit"]).map { String($0.prefix(8)) } ?? unknown
        let branch = text(info["ConchBuildBranch"]) ?? unknown
        return UnreviewedBuild(commit: commit, branch: branch, startedBy: text(info["ConchBuildStartedBy"]))
    }

    private static func text(_ value: Any?) -> String? {
        guard let value = (value as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty else { return nil }
        return value
    }
}
