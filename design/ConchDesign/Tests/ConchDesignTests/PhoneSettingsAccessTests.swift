import XCTest
@testable import ConchDesign

final class PhoneSettingsAccessTests: XCTestCase {
    func testPublishedAndRefusedSettingsAreReadOnlyIndependently() {
        var access = PhoneSettingsAccess(macOnlySettings: ["chief-leads", "chief-route-delay"])
        XCTAssertFalse(access.canEdit("chief-leads"))
        XCTAssertFalse(access.canEdit("chief-route-delay"))
        XCTAssertTrue(access.canEdit("read-full"))
        access.recordRefusal(key: "future-key", code: "mac-only-setting")
        access.recordRefusal(key: "ordinary-key", code: "unavailable")
        XCTAssertFalse(access.canEdit("future-key"))
        XCTAssertTrue(access.canEdit("ordinary-key"))
        XCTAssertTrue(PhoneSettingsAccess().canEdit("chief-leads"), "older daemons publish no list")
    }

    func testPublishedAndRefusedRequestsAreTheMacsIndependently() {
        var access = PhoneSettingsAccess(macOnlyRequests: ["config-toggle", "config-rollback"])
        XCTAssertFalse(access.canSend("config-toggle"))
        XCTAssertTrue(access.canSend("session-start"))
        XCTAssertTrue(access.canEdit("config-toggle"), "a request kind is not a setting")
        access.recordRefusal(kind: "account-tools", code: "mac-only")
        access.recordRefusal(kind: "session-fork", code: "mac-only-setting")
        XCTAssertFalse(access.canSend("account-tools"))
        XCTAssertTrue(access.canSend("session-fork"))
        XCTAssertTrue(PhoneSettingsAccess().canSend("config-toggle"), "older daemons publish no list")
    }
}
