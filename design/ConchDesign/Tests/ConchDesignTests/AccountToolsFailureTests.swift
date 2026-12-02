import XCTest
@testable import ConchDesign

final class AccountToolsFailureTests: XCTestCase {
    func testOnlyAMacOnlyRefusalIsSaidWithoutAnUpdateThatMayStillBeRunning() {
        let refused = AccountToolsFailure(error: "Only conch's Mac app can do that.", code: "mac-only")
        XCTAssertEqual(refused, .macOnly("Only conch's Mac app can do that."))
        XCTAssertEqual(refused.message(onPhone: false), "Only conch's Mac app can do that.", "the Mac shows the daemon's words as they are")
        XCTAssertNotEqual(refused.message(onPhone: true), "Only conch's Mac app can do that.", "the phone says where it is done")

        for code in [nil, "mac-only-setting", "invalid"] as [String?] {
            let failed = AccountToolsFailure(error: "The install failed.", code: code)
            XCTAssertEqual(failed, .mayStillBeRunning("The install failed."))
            XCTAssertTrue(failed.message(onPhone: false).hasPrefix("The install failed. "), "said, with what may still be running")
        }
    }
}
