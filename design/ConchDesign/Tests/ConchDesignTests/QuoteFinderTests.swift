import JavaScriptCore
import XCTest
@testable import ConchDesign

/// The finder itself (`AgentInk.finder`), run against a small page of blocks and inline text nodes with deterministic range
/// geometry: a range's rect is its start node's index and offset, then its end node's index and offset, each plus one
/// (`[startNode, startOffset, endNode + 1, endOffset + 1]`), and a hidden node's has no width.
final class QuoteFinderTests: XCTestCase {
    /// One JavaScript engine with the page in it. A page is a list of blocks (`<p>`, display block): a string is one text
    /// node; a list is inline `<span>`s, one text node each, and "<br>" a line break among them.
    private final class Page {
        let js = JSContext()!
        let run: JSValue

        init() throws {
            js.evaluateScript(#"""
                const window = { innerWidth: 800 };
                const NodeFilter = { SHOW_ELEMENT: 1, SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2, FILTER_SKIP: 3 };
                let root = null, texts = [], observers = [], scrolled = -1;
                class MutationObserver { constructor(callback) { this.callback = callback; } observe() { observers.push(this.callback); } }
                const listeners = {};
                function addEventListener(type, listener) { (listeners[type] = listeners[type] || []).push(listener); }
                const adopt = (parent, child) => { child.parentNode = parent; child.parentElement = parent; parent.childNodes.push(child); return child; };
                const element = (nodeName, display, mark) => ({ nodeType: 1, nodeName, display, childNodes: [], scrollIntoView() { scrolled = mark; } });
                const text = (data) => { const node = { nodeType: 3, data, index: texts.length, hidden: false }; texts.push(node); return node; };
                const document = {
                    get body() { return root; },
                    get documentElement() { return root; },
                    // Depth first, in document order, as a TreeWalker's nextNode goes: what it isn't shown it skips, and what
                    // its filter rejects it skips with all inside it.
                    createTreeWalker(start, show, filter) {
                        const out = [];
                        const visit = (node) => {
                            for (const child of node.childNodes || []) {
                                const verdict = (child.nodeType === 1 ? show & 1 : show & 4) ? filter.acceptNode(child) : NodeFilter.FILTER_SKIP;
                                if (verdict === NodeFilter.FILTER_ACCEPT) out.push(child);
                                if (verdict !== NodeFilter.FILTER_REJECT) visit(child);
                            }
                        };
                        visit(start);
                        let i = 0;
                        return { nextNode: () => out[i++] || null };
                    },
                    createRange: () => ({
                        setStart(n, o) { this.start = [n, o]; }, setEnd(n, o) { this.end = [n, o]; },
                        getBoundingClientRect() { return { left: this.start[0].index, top: this.start[1], width: this.start[0].hidden ? 0 : this.end[0].index + 1, height: this.end[1] + 1 }; },
                    }),
                };
                const getComputedStyle = (element) => ({ display: element.display });
                function setPage(blocks) {
                    root = element("BODY", "block", -1);
                    texts = [];
                    scrolled = -1;
                    blocks.forEach((block, mark) => {
                        const p = adopt(root, element("P", "block", mark));
                        for (const part of Array.isArray(block) ? block : [block]) {
                            if (part === "<br>") adopt(p, element("BR", "inline", mark));
                            else if (Array.isArray(block)) adopt(adopt(p, element("SPAN", "inline", mark)), text(part));
                            else adopt(p, text(part));
                        }
                    });
                    adopt(root, element("SCRIPT", "none", -1)).childNodes.push(text("var hidden = 'Hidden words';"));
                    // The page changed: as a MutationObserver hears it.
                    for (const heard of observers) heard([]);
                }
                """#)
            run = try XCTUnwrap(js.evaluateScript("(function(marks, scrollBlock) { \(AgentInk.finder) })"))
        }

        /// What the finder answers for one quote on `blocks`, the first `hidden` text nodes hidden.
        func find(_ blocks: [Any], _ quote: String, scroll: Bool = false, hidden: Int = 0) throws -> [String: Any] {
            js.objectForKeyedSubscript("setPage").call(withArguments: [blocks])
            if hidden > 0 { js.evaluateScript("texts.slice(0, \(hidden)).forEach(n => n.hidden = true)") }
            return try look(quote, scroll: scroll)
        }

        /// What it answers for a quote on the page as it is, unchanged since the last look.
        func look(_ quote: String, scroll: Bool = false) throws -> [String: Any] {
            let arguments: [Any] = scroll ? [[["m", "quote", quote]], "center"] : [[["m", "quote", quote]]]
            let result = run.call(withArguments: arguments)
            XCTAssertNil(js.exception, "\(String(describing: js.exception))")
            return try XCTUnwrap(result?.toDictionary() as? [String: Any])
        }

        var scrolled: Int32 { js.evaluateScript("scrolled").toInt32() }
    }

    private func rect(_ result: [String: Any]) -> [Int]? { (result["found"] as? [String: [Int]])?["m"] }

    func testQuotesFoldWithoutGuessingAndKeepTheirOriginalRanges() throws {
        let page = try Page()
        XCTAssertEqual(rect(try page.find(["Before HELLO WORLD after"], "hello world")), [0, 7, 1, 19])
        XCTAssertEqual(rect(try page.find(["A\u{00a0} \nB"], "a b")), [0, 0, 1, 6])
        XCTAssertEqual(rect(try page.find(["She said “Go”"], "she said \"go\"")), [0, 0, 1, 14])
        XCTAssertEqual(rect(try page.find(["It’s ready"], "it's ready")), [0, 0, 1, 11])
        XCTAssertEqual(rect(try page.find(["X – Y — Z"], "x - y - z")), [0, 0, 1, 10])
        XCTAssertEqual(rect(try page.find(["Start", "finish"], "start finish")), [0, 0, 2, 7])
        XCTAssertEqual(rect(try page.find(["ALPHA", "Alpha"], "Alpha")), [1, 0, 2, 6], "an exact match wins")
        XCTAssertEqual(rect(try page.find(["Alpha", "Alpha", "Alpha", "ALPHA"], "Alpha", hidden: 2)), [2, 0, 3, 6], "the first drawn")
        XCTAssertNil(rect(try page.find(["Hidden words"], "hidden words", hidden: 1)), "a script's words are never the page's")
        let ambiguous = try page.find(["First ALPHA!", "Second Alpha!"], "alpha")
        XCTAssertNil(rect(ambiguous))
        XCTAssertEqual((ambiguous["ambiguous"] as? [String: [String]])?["m"], ["First ALPHA! (0, 6)", "Second Alpha! (1, 7)"])
        XCTAssertEqual(rect(try page.find(["Ignore", "The TARGET"], "the target", scroll: true)), [1, 0, 2, 11])
        XCTAssertEqual(page.scrolled, 1)
    }

    /// Inline text nodes in one block run on into each other, folded as on the page: no space between them unless the
    /// page has one, a <br> or another block breaks the line.
    func testInlineNodesInOneBlockRunOnAndALineBreakIsASpace() throws {
        let page = try Page()
        XCTAssertEqual(rect(try page.find([["Hello ", "WORLD", " again"]], "hello world again")), [0, 0, 3, 7])
        XCTAssertEqual(rect(try page.find([["Sign", "UP"]], "signup")), [0, 0, 2, 3])
        XCTAssertNil(rect(try page.find([["Sign", "UP"]], "sign up")))
        XCTAssertEqual(rect(try page.find([["Line one", "<br>", "line TWO"]], "line one line two")), [0, 0, 2, 9])
        XCTAssertEqual(rect(try page.find([["Ends here"], ["NEXT block"]], "ends here next block")), [0, 0, 2, 11])
    }

    /// The page and the quote are folded the same way, a character at a time, and a match's range is still the page's own
    /// characters where folding made more of them, or fewer.
    func testFoldingIsUnicodesAndKeepsThePagesOwnRange() throws {
        let page = try Page()
        // A final sigma in the quote, a capital sigma on the page.
        XCTAssertEqual(rect(try page.find(["ΟΔΟΣ ΑΘΗΝΩΝ"], "οδος")), [0, 0, 1, 5])
        // İ is two units folded (i and a combining dot): the range starts on it and ends where the words do.
        XCTAssertEqual(rect(try page.find(["VISIT İSTANBUL NOW"], "İstanbul now")), [0, 6, 1, 19])
        // One ligature, two letters folded.
        XCTAssertEqual(rect(try page.find(["Open the ﬁle menu"], "the file menu")), [0, 5, 1, 18])
        // Full-width letters.
        XCTAssertEqual(rect(try page.find(["ＡＣＭＥ Corp"], "acme corp")), [0, 0, 1, 10])
        // The minus sign is a dash like the others.
        XCTAssertEqual(rect(try page.find(["X – Y — Z − W"], "x - y - z - w")), [0, 0, 1, 14])
        // An accent written apart matches one written in its letter; a letter without it doesn't.
        XCTAssertEqual(rect(try page.find(["Café au lait"], "CAFE\u{301} AU LAIT")), [0, 0, 1, 13])
        XCTAssertNil(rect(try page.find(["Order a café"], "order a cafe")))
        // An accent written apart on the page matches one written in its letter in the quote.
        XCTAssertEqual(rect(try page.find(["Cafe\u{301} au lait"], "CAFÉ AU LAIT")), [0, 0, 1, 14])
        // A match never ends inside one of the page's characters: 대하 is not in 대한, though 한 folds to 하 and a final ㄴ.
        XCTAssertNil(rect(try page.find(["대한민국"], "대하")))
        XCTAssertNil(rect(try page.find(["Open the ﬁle menu"], "ile menu")))
    }

    /// What it keeps of a page between looks is the page's as it is now: a change to it is read on the next look.
    func testThePageIsReadAgainAfterItChanges() throws {
        let page = try Page()
        XCTAssertEqual(rect(try page.find(["Old words here"], "OLD WORDS")), [0, 0, 1, 10])
        XCTAssertNil(rect(try page.find(["New words here"], "OLD WORDS")))
        XCTAssertEqual(rect(try page.look("new WORDS")), [0, 0, 1, 10])
        // Not there even folded, then there.
        XCTAssertNil(rect(try page.find(["Alpha"], "BETA")))
        XCTAssertNil(rect(try page.look("BETA")))
        XCTAssertEqual(rect(try page.find(["Beta"], "BETA")), [0, 0, 1, 5])
        // A resize that makes an inline element a block (a media query) breaks the line there from the next look.
        XCTAssertEqual(rect(try page.find([["Sign", "UP"]], "signup")), [0, 0, 2, 3])
        XCTAssertNil(rect(try page.look("sign up")))
        page.js.evaluateScript("texts[1].parentElement.display = 'block'; (listeners.resize || []).forEach((heard) => heard())")
        XCTAssertNil(rect(try page.look("signup")))
        XCTAssertEqual(rect(try page.look("sign up")), [0, 0, 2, 3])
    }
}
