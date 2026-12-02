import XCTest
@testable import ConchDesign

/// The window's line for an unreviewed conch.app, from its Info.plist's provenance stamp (scripts/build-app.sh).
final class BuildProvenanceTests: XCTestCase {
    /// An Info.plist's dictionary, read as the app reads its own: through the property list parser.
    private func info(_ entries: String) throws -> [String: Any] {
        let xml = #"<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>"# + entries + "</dict></plist>"
        return try XCTUnwrap(PropertyListSerialization.propertyList(from: Data(xml.utf8), format: nil) as? [String: Any])
    }

    func testAReviewedBuildHasNoLine() throws {
        let reviewed = try info("""
        <key>ConchDaemonSource</key><string>checkout</string>
        <key>ConchBuildReviewed</key><true/>
        <key>ConchBuildCommit</key><string>7165dc4ed9370ba2d12c7f358277febe546eda28</string>
        """)
        XCTAssertNil(BuildProvenance.unreviewed(info: reviewed))
    }

    func testAnUnreviewedBuildSaysItsCommitBranchAndSession() throws {
        let stamped = try info("""
        <key>ConchDaemonSource</key><string>checkout</string>
        <key>ConchBuildReviewed</key><false/>
        <key>ConchBuildCommit</key><string>7165dc4ed9370ba2d12c7f358277febe546eda28</string>
        <key>ConchBuildBranch</key><string>feat/build-provenance</string>
        <key>ConchBuildStartedBy</key><string>s-alpha</string>
        """)
        XCTAssertEqual(BuildProvenance.unreviewed(info: stamped),
                       UnreviewedBuild(commit: "7165dc4e", branch: "feat/build-provenance", startedBy: "s-alpha"))
        let atATerminal = try info("""
        <key>ConchBuildReviewed</key><false/>
        <key>ConchBuildCommit</key><string>7165dc4ed9370ba2d12c7f358277febe546eda28</string>
        <key>ConchBuildBranch</key><string>main</string>
        <key>ConchBuildStartedBy</key><string></string>
        """)
        XCTAssertEqual(BuildProvenance.unreviewed(info: atATerminal), UnreviewedBuild(commit: "7165dc4e", branch: "main"))
    }

    /// A development build with no stamp was made some other way, or had it taken out; a release is never stamped.
    func testAMissingStampIsUnreviewedOnADevelopmentBuildOnly() throws {
        let unstamped = try info("<key>ConchDaemonSource</key><string>checkout</string>")
        XCTAssertEqual(BuildProvenance.unreviewed(info: unstamped), UnreviewedBuild(commit: "unknown", branch: "unknown", stamped: false))
        XCTAssertNil(BuildProvenance.unreviewed(info: try info("<key>ConchDaemonSource</key><string>bundled</string>")))
    }
}
