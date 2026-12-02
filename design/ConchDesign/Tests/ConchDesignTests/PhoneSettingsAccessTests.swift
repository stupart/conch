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
}
