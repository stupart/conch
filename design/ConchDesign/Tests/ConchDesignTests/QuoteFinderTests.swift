import JavaScriptCore
import XCTest
@testable import ConchDesign

/// Exercise the actual page script with small text nodes and deterministic range geometry.
final class QuoteFinderTests: XCTestCase {
    func testQuotesFoldWithoutGuessingAndKeepTheirOriginalRanges() throws {
        let js = try XCTUnwrap(JSContext())
        js.evaluateScript(#"""
            const window = { innerWidth: 800 };
            const NodeFilter = { SHOW_TEXT: 4, FILTER_REJECT: 2, FILTER_ACCEPT: 1 };
            const root = { nodeName: "BODY", parentElement: null };
            let nodes = [], scrolled = -1;
            const document = {
                body: root, documentElement: root,
                createTreeWalker: () => { let i = 0; return { nextNode: () => nodes[i++] || null }; },
                createRange: () => ({
                    setStart(n, o) { this.start = [n, o]; }, setEnd(n, o) { this.end = [n, o]; },
                    getBoundingClientRect() { return { left: this.start[0].index, top: this.start[1], width: this.start[0].hidden ? 0 : this.end[0].index + 1, height: this.end[1] + 1 }; },
                }),
            };
            const getComputedStyle = (element) => ({ display: element === root ? "block" : "block", visibility: "visible" });
            function setPage(parts) {
                scrolled = -1;
                nodes = parts.map((data, index) => {
                    const parent = { nodeName: "P", parentElement: root, getClientRects: () => [1], scrollIntoView: () => { scrolled = index; } };
                    return { data, index, parentNode: parent, parentElement: parent };
                });
            }
            """#)
        let run = try XCTUnwrap(js.evaluateScript("(function(marks, scrollBlock) { \(AgentInk.finder) })"))
        func find(_ parts: [String], _ quote: String, scroll: Bool = false, hiddenBefore: Int = 0) throws -> [String: Any] {
            js.objectForKeyedSubscript("setPage").call(withArguments: [parts])
            if hiddenBefore > 0 { js.evaluateScript("nodes.slice(0, \(hiddenBefore)).forEach(n => n.hidden = true)") }
            let arguments: [Any] = scroll ? [[["m", "quote", quote]], "center"] : [[["m", "quote", quote]]]
            let result = run.call(withArguments: arguments)
            XCTAssertNil(js.exception, "\(String(describing: js.exception))")
            return try XCTUnwrap(result?.toDictionary() as? [String: Any])
        }
        func rect(_ result: [String: Any]) -> [Int]? { (result["found"] as? [String: [Int]])?["m"] }

        XCTAssertEqual(rect(try find(["Before HELLO WORLD after"], "hello world")), [0, 7, 1, 19])
        XCTAssertEqual(rect(try find(["A\u{00a0} \nB"], "a b")), [0, 0, 1, 6])
        XCTAssertEqual(rect(try find(["She said “Go”"], "she said \"go\"")), [0, 0, 1, 14])
        XCTAssertEqual(rect(try find(["It’s ready"], "it's ready")), [0, 0, 1, 11])
        XCTAssertEqual(rect(try find(["X – Y — Z"], "x - y - z")), [0, 0, 1, 10])
        XCTAssertEqual(rect(try find(["Start", "finish"], "start finish")), [0, 0, 2, 7])
        XCTAssertEqual(rect(try find(["ALPHA", "Alpha"], "Alpha")), [1, 0, 2, 6], "an exact match wins")
        XCTAssertEqual(rect(try find(Array(repeating: "Alpha", count: 21) + ["Alpha", "ALPHA"], "Alpha", hiddenBefore: 21)), [21, 0, 22, 6])
        let ambiguous = try find(["First ALPHA!", "Second Alpha!"], "alpha")
        XCTAssertNil(rect(ambiguous))
        XCTAssertEqual((ambiguous["ambiguous"] as? [String: [String]])?["m"], ["First ALPHA! (0, 6)", "Second Alpha! (1, 7)"])
        XCTAssertEqual(rect(try find(["Ignore", "The TARGET"], "the target", scroll: true)), [1, 0, 2, 11])
        XCTAssertEqual(js.evaluateScript("scrolled").toInt32(), 1)
    }
}
