import XCTest
@testable import ConchDesign

/// Which cookie a profile takes from Default when the Workbench opens it (OursMark.swift). The values are stand-ins of
/// the real mark's shape.
final class OursMarkTests: XCTestCase {
    private let now = Date(timeIntervalSince1970: 1_796_428_800) // 2026-12-04

    private func cookie(_ name: String, _ domain: String, value: String = "v1.1796428800.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                        expires: TimeInterval = 365 * 86_400) -> HTTPCookie {
        HTTPCookie(properties: [
            .name: name, .value: value, .domain: domain, .path: "/", .secure: "TRUE",
            .expires: now.addingTimeInterval(expires),
        ])!
    }

    func testTakesDefaultsMarkAndNothingElse() {
        let mark = cookie("bp_ours", ".blueprintstudio.ai")
        let defaults = [cookie("session", ".blueprintstudio.ai"), cookie("bp_ours", ".example.com"), mark, cookie("_ga", ".blueprintstudio.ai")]
        XCTAssertEqual(OursMark.toCopy(from: defaults, into: [cookie("theme", "tools.blueprintstudio.ai")], now: now), mark)
    }

    func testNothingWhenDefaultHasNoGoodMark() {
        XCTAssertNil(OursMark.toCopy(from: [cookie("session", ".blueprintstudio.ai")], into: [], now: now))
        XCTAssertNil(OursMark.toCopy(from: [cookie("bp_ours", ".blueprintstudio.ai", expires: -60)], into: [], now: now))
    }

    func testAProfileKeepsAGoodMarkOfItsOwn() {
        let defaults = [cookie("bp_ours", ".blueprintstudio.ai")]
        XCTAssertNil(OursMark.toCopy(from: defaults, into: [cookie("bp_ours", ".blueprintstudio.ai", value: "v1.1.B")], now: now))
        let expired = cookie("bp_ours", ".blueprintstudio.ai", value: "v1.1.B", expires: -60)
        XCTAssertEqual(OursMark.toCopy(from: defaults, into: [expired], now: now), defaults[0])
    }
}
