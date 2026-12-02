import XCTest
@testable import ConchDesign

final class TeamBurstTests: XCTestCase {
    func testOnlyABurstOfMoreThanEightSessionsIsConfirmed() {
        XCTAssertFalse(TeamBurst.needsConfirmation(0))
        XCTAssertFalse(TeamBurst.needsConfirmation(8))
        XCTAssertTrue(TeamBurst.needsConfirmation(9))
        XCTAssertNil(TeamBurst.question(.resume, count: 8, team: "Blueprint"))
        XCTAssertNotNil(TeamBurst.question(.fork, count: 23, team: "Blueprint"))
    }
}
