import XCTest
@testable import ConchDesign

final class CodexCitationTests: XCTestCase {
    private let block = "<oai-mem-citation>\n<citation_entries>\nMEMORY.md:10-12|note=[build steps]\n</citation_entries>\n"
        + "<rollout_ids>\n019a0000-aaaa-7bbb-8ccc-000000000001\n</rollout_ids>\n</oai-mem-citation>"

    func testAReplyIsShownWithoutTheCitationItEndsWithAndKeepsATagItOnlyWritesAbout() {
        XCTAssertEqual(CodexCitation.hidden(in: "The build is fixed.\n\n\(block)\n"), "The build is fixed.")
        let about = "Codex ends a reply with an `<oai-mem-citation>` block when it used its memory."
        XCTAssertEqual(CodexCitation.hidden(in: about), about)
        let unclosed = "Done.\n<oai-mem-citation>\nand then more words"
        XCTAssertEqual(CodexCitation.hidden(in: unclosed), unclosed)
        // A preview stops partway through the block: what has begun is not shown either.
        XCTAssertEqual(CodexCitation.hidden(in: "Tests pass.\n\n<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2|no", cut: true), "Tests pass.")
        XCTAssertEqual(CodexCitation.hidden(in: "Tests pass.\n\n<oai-mem-cit", cut: true), "Tests pass.")
    }
}
