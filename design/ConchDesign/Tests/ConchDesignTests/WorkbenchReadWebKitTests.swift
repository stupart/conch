import AppKit
import WebKit
import XCTest
@testable import ConchDesign

/// A read of the whole page in real WebKit (`WorkbenchScript`, `options.whole`), as `WorkbenchPage` runs it in conch's
/// own content world. 2026-12-03: an agent left conch's browser for Chrome, "Conch's reader cuts long pages short": the
/// script kept 12,000 characters and 150 links of any page, and read no pictures. These hold a whole read to the page's
/// last word and link; to the words and elements WebKit's `innerText` and `querySelectorAll` leave out (an open shadow
/// root's, a same-site frame's); to naming what it can't reach (a sandboxed frame); to its images; and to scrolling a
/// page that loads more as it is scrolled, then putting it back.
@MainActor
final class WorkbenchReadWebKitTests: XCTestCase {
    /// conch's world, held as the app holds it (`WorkbenchPage.world`).
    private static let world = WKContentWorld.world(name: WorkbenchScript.contentWorld)

    private var window: NSWindow?

    override func tearDown() {
        MainActor.assumeIsolated {
            window?.orderOut(nil)
            window = nil
        }
        super.tearDown()
    }

    private func view(_ html: String) async throws -> WKWebView {
        _ = NSApplication.shared
        NSApp.setActivationPolicy(.prohibited)
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        let view = WKWebView(frame: CGRect(x: 0, y: 0, width: 800, height: 600), configuration: configuration)
        let window = NSWindow(contentRect: NSRect(x: -30_000, y: -30_000, width: 800, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = view
        window.orderFrontRegardless()
        self.window = window
        view.loadHTMLString(html, baseURL: URL(string: "https://swatchbook.example/"))
        let deadline = Date().addingTimeInterval(10)
        while view.isLoading || view.url == nil {
            guard Date() < deadline else { throw XCTSkip("WebKit didn't load a page in this process") }
            try await Task.sleep(nanoseconds: 20_000_000)
        }
        try await Task.sleep(nanoseconds: 200_000_000)
        return view
    }

    /// The whole read, as the app writes it to the daemon's file: the script's `json`, parsed.
    private func read(_ view: WKWebView, scroll: Bool = false, selector: String? = nil) async throws -> [String: Any] {
        let arguments: [String: Any] = [
            "op": "read", "how": selector == nil ? "" : "selector", "what": selector ?? "", "text": "", "submit": false,
            "options": ["whole": true, "scroll": scroll],
        ]
        let value = try await view.callAsyncJavaScript(WorkbenchScript.page, arguments: arguments, in: nil, contentWorld: Self.world)
        let answer = try XCTUnwrap(value as? [String: Any])
        let json = try XCTUnwrap(answer["json"] as? String, "a whole read answers its JSON: \(answer)")
        return try XCTUnwrap(try JSONSerialization.jsonObject(with: Data(json.utf8)) as? [String: Any])
    }

    private func list(_ read: [String: Any], _ kind: String) -> [[String: Any]] {
        read[kind] as? [[String: Any]] ?? []
    }

    func testAWholeReadHoldsALongPageToItsLastWordAndLink() async throws {
        let lines = (0..<1_500).map { "<p>Line \($0) of the long page goes on about nothing much.</p>" }.joined()
        let links = (0..<400).map { "<a href=\"/r/\($0)\">Result \($0)</a> " }.joined()
        let view = try await view("<!doctype html><html><body>\(lines)\(links)<p>The very last words of the document.</p></body></html>")
        let whole = try await read(view)
        let text = try XCTUnwrap(whole["text"] as? String)
        XCTAssertGreaterThan(text.count, 5 * WorkbenchScript.textMax)
        XCTAssertTrue(text.hasSuffix("The very last words of the document."), String(text.suffix(80)))
        let found = list(whole, "links")
        XCTAssertEqual(found.count, 400)
        XCTAssertEqual(found.last?["text"] as? String, "Result 399")
        XCTAssertEqual(found.last?["href"] as? String, "https://swatchbook.example/r/399")
        XCTAssertNil(whole["cut"], "nothing past the ceiling, so nothing left out")
    }

    func testItReadsOpenShadowRootsAndASameSiteFrameAndNamesAFrameItCantReach() async throws {
        let view = try await view("""
        <!doctype html><html><body>
        <p>Light words before</p>
        <price-card id="card"><span slot="note">Slotted note</span></price-card>
        <p>Light words after</p>
        <iframe id="same" srcdoc="<p>Frame words here</p>" style="width:300px;height:80px"></iframe>
        <iframe id="walled" sandbox srcdoc="<p>Walled words</p>" style="width:300px;height:80px"></iframe>
        <script>
        const root = document.getElementById("card").attachShadow({ mode: "open" });
        root.innerHTML = '<h2>Pro plan</h2><p>Shadow words</p><slot name="note"></slot><a href="/buy">Buy the pro plan</a>';
        document.getElementById("card").addEventListener("click", (event) => { window.clicked = event.composedPath()[0].textContent; });
        </script>
        </body></html>
        """)
        try await Task.sleep(nanoseconds: 300_000_000)
        let whole = try await read(view)
        let text = try XCTUnwrap(whole["text"] as? String)
        for words in ["Light words before", "Pro plan", "Shadow words", "Slotted note", "Light words after", "Frame words here"] {
            XCTAssertTrue(text.contains(words), "\(words) in \(text)")
        }
        XCTAssertFalse(text.contains("Walled words"))
        // In the order a person reads them: the component between the paragraphs round it, the frame after the page.
        let order = ["Light words before", "Shadow words", "Light words after", "[frame about:srcdoc]"].compactMap { text.range(of: $0)?.lowerBound }
        XCTAssertEqual(order, order.sorted())
        XCTAssertEqual(order.count, 4)
        let frames = (whole["frames"] as? [[String: Any]] ?? []).map { "\($0["src"] ?? "") \($0["read"] ?? "")" }
        XCTAssertEqual(frames, ["about:srcdoc 1", "about:srcdoc 0"])
        let buy = try XCTUnwrap(list(whole, "links").first { $0["text"] as? String == "Buy the pro plan" })
        XCTAssertEqual(buy["href"] as? String, "https://swatchbook.example/buy")
        XCTAssertEqual((whole["headings"] as? [[String: Any]])?.first?["text"] as? String, "Pro plan")
        // Its ref is the read's: a click on it lands inside the component.
        let ref = try XCTUnwrap(buy["ref"] as? String)
        let clicked = try await view.callAsyncJavaScript(WorkbenchScript.page, arguments: ["op": "click", "how": "ref", "what": ref, "text": "", "submit": false], in: nil, contentWorld: Self.world) as? [String: Any]
        XCTAssertEqual(clicked?["clicked"] as? String, "link \"Buy the pro plan\"")
        let heard = try await view.callAsyncJavaScript("return window.clicked", arguments: [:], in: nil, contentWorld: .page) as? String
        XCTAssertEqual(heard, "Buy the pro plan")
    }

    func testItListsImagesByAddressWordsAndSizeAndADataOneByItsKindAlone() async throws {
        let dot = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAADCAIAAAA2iEnWAAAAEElEQVR4nGP4z8AARAwoFABE0AX7pM/egAAAAABJRU5ErkJggg=="
        let view = try await view("""
        <!doctype html><html><body>
        <img id="dot" src="data:image/png;base64,\(dot)" alt="A dot">
        <img src="https://cdn.swatchbook.example/plan.jpg?X-Amz-Signature=abc123" alt="Floor plan">
        <div style="width:200px;height:100px;background-image:url('/hero.jpg')"></div>
        <img src="/hidden.png" alt="Tucked away" style="display:none">
        </body></html>
        """)
        try await Task.sleep(nanoseconds: 200_000_000)
        let whole = try await read(view)
        let images = list(whole, "images")
        XCTAssertEqual(images.count, 4)
        XCTAssertEqual(images[0]["src"] as? String, "data:image/png;base64")
        XCTAssertEqual(images[0]["dataChars"] as? Int, 22 + dot.count)
        XCTAssertEqual(images[0]["alt"] as? String, "A dot")
        XCTAssertEqual([images[0]["width"] as? Int, images[0]["height"] as? Int], [2, 3])
        XCTAssertEqual(images[1]["src"] as? String, "https://cdn.swatchbook.example/plan.jpg?X-Amz-Signature=abc123")
        XCTAssertEqual(images[1]["alt"] as? String, "Floor plan")
        XCTAssertEqual(images[2]["src"] as? String, "https://swatchbook.example/hidden.png")
        XCTAssertEqual(images[2]["shown"] as? Bool, false)
        XCTAssertEqual(images[3]["src"] as? String, "https://swatchbook.example/hero.jpg")
        XCTAssertEqual(images[3]["kind"] as? String, "background")
        XCTAssertEqual([images[3]["width"] as? Int, images[3]["height"] as? Int], [200, 100])
        // Each has a ref of its own, after every link, button and field's.
        XCTAssertEqual(Set(images.compactMap { $0["ref"] as? String }).count, 4)
    }

    func testScrollingFirstReadsWhatThePageLoadsAsItIsScrolledThenPutsItBack() async throws {
        let view = try await view("""
        <!doctype html><html><body style="margin:0">
        \((0..<40).map { "<p style=\"height:40px;margin:0\">Starting line \($0)</p>" }.joined())
        <script>
        let batches = 0;
        setInterval(() => {
            if (batches >= 3 || window.scrollY + window.innerHeight < document.body.scrollHeight - 80) return;
            batches += 1;
            for (let i = 0; i < 30; i++) { const p = document.createElement("p"); p.style.cssText = "height:40px;margin:0"; p.textContent = "Loaded batch " + batches + " line " + i; document.body.appendChild(p); }
        }, 50);
        </script>
        </body></html>
        """)
        let before = try await read(view)
        XCTAssertFalse((before["text"] as? String ?? "").contains("Loaded batch"))
        let scrolled = try await read(view, scroll: true)
        let text = try XCTUnwrap(scrolled["text"] as? String)
        XCTAssertTrue(text.contains("Loaded batch 3 line 29"), String(text.suffix(200)))
        let report = try XCTUnwrap(scrolled["scrolled"] as? [String: Any])
        XCTAssertEqual(report["stopped"] as? String, "end")
        XCTAssertEqual(report["from"] as? Int, 1_600)
        XCTAssertEqual(report["to"] as? Int, 1_600 + 3 * 30 * 40)
        let back = try await view.callAsyncJavaScript("return window.scrollY", arguments: [:], in: nil, contentWorld: .page) as? Int
        XCTAssertEqual(back, 0, "the page is put back where it was")
    }

    func testAWholeReadIsWrittenForTheDaemonItsOwnersAlone() throws {
        XCTAssertNil(WorkbenchScript.readFileName(request: "../x"))
        let name = try XCTUnwrap(WorkbenchScript.readFileName(request: "mq2abc-1x2y3z"))
        XCTAssertEqual(name, "mq2abc-1x2y3z.read.json")
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("conch-read-\(UUID().uuidString)").path
        try FileManager.default.createDirectory(atPath: folder, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(atPath: folder) }
        let path = try XCTUnwrap(WorkbenchScript.saveRead("{\"text\":\"é\"}", folder: folder, name: name))
        XCTAssertEqual(try String(contentsOfFile: path, encoding: .utf8), "{\"text\":\"é\"}")
        let mode = try XCTUnwrap(try FileManager.default.attributesOfItem(atPath: path)[.posixPermissions] as? Int)
        XCTAssertEqual(mode, 0o600)
    }
}
