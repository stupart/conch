import CoreGraphics
import Foundation

/// Agent ink: the marks an agent published over its result (`scene.marks`), as canvas marks in the user's canvas, so
/// his ink and the agent's are one document drawn by one builder (`CanvasInk`). This is the geometry, pure: an agent's
/// numbers mapped onto what they are fractions of, and a mark placed on something conch found (a selector's element, a
/// quote's words), in a display's own 0-1 space, top left, y down. Where on screen those things are is the Mac app's to
/// find.
public enum AgentInk {
    /// The kinds an agent draws (`REVIEW_MARK_KINDS`).
    public enum Kind: String, CaseIterable, Sendable {
        case arrow, box, ellipse, highlight, text, pin, stroke
    }

    /// A mark whose numbers are 0 to 1 of `frame`, itself a rect in the display's 0-1 space: a canvas (the whole display
    /// it was drawn on) or an image (where conch shows it). Nil when the mark lacks the geometry its kind takes: the daemon
    /// checked it, but nothing is ever drawn at a guessed position.
    public static func mark(
        id: String, kind: Kind, label: String?,
        at: CGPoint?, to: CGPoint?, rect: CGRect?, pts: [CGPoint],
        in frame: CGRect
    ) -> CanvasMark? {
        // An agent's line is even: a full pressure, where a mouse's would be read from its speed.
        func map(_ point: CGPoint) -> CanvasPoint {
            CanvasPoint(x: Double(frame.minX + point.x * frame.width), y: Double(frame.minY + point.y * frame.height), p: 1)
        }
        func mark(_ kind: CanvasMark.Kind, _ points: [CGPoint]) -> CanvasMark {
            CanvasMark(kind: kind, author: .agent, points: points.map(map), text: label, id: id)
        }
        switch kind {
        case .arrow:
            guard let at, let to else { return nil }
            return mark(.arrow, [at, to])
        case .box, .ellipse, .highlight:
            guard let rect, rect.width > 0, rect.height > 0 else { return nil }
            return mark(canvasKind(kind), [rect.origin, CGPoint(x: rect.maxX, y: rect.maxY)])
        case .pin:
            guard let at else { return nil }
            return mark(.note, [at])
        case .text:
            guard let at, label?.isEmpty == false else { return nil }
            return mark(.text, [at])
        case .stroke:
            guard pts.count >= 2 else { return nil }
            return mark(.pen, pts)
        }
    }

    /// Room, in points, round what a box or an ellipse is drawn about (panel-lab's `agentInk`: 10 across, 8 down).
    static let padding = CGSize(width: 10, height: 8)
    /// How far an arrow's tail stands off what it points at, across and down (the lab's 150 and 70).
    static let reach = CGSize(width: 150, height: 70)
    /// How close to a display's edge a placed mark may come.
    static let margin: CGFloat = 40

    /// A mark conch places itself, on something it found: `element` in the display's 0-1 space, the display `size`
    /// points across. A box or an ellipse padded round it, a highlight over it, an arrow from clear space beside it
    /// pointing in, a pin on its top right corner, text under it. Nil for a stroke, which is its own points and so is
    /// drawn on a canvas or an image, never on an element.
    public static func mark(id: String, kind: Kind, label: String?, on element: CGRect, size: CGSize) -> CanvasMark? {
        guard size.width > 0, size.height > 0, element.width > 0, element.height > 0 else { return nil }
        let found = CGRect(x: element.minX * size.width, y: element.minY * size.height, width: element.width * size.width, height: element.height * size.height)
        let room = CGRect(origin: .zero, size: size).insetBy(dx: margin, dy: margin)
        func clamp(_ point: CGPoint) -> CGPoint {
            CGPoint(x: min(max(point.x, room.minX), room.maxX), y: min(max(point.y, room.minY), room.maxY))
        }
        let points: [CGPoint]
        switch kind {
        case .box, .ellipse:
            let around = found.insetBy(dx: -padding.width, dy: -padding.height)
            points = [around.origin, CGPoint(x: around.maxX, y: around.maxY)]
        case .highlight:
            let over = found.insetBy(dx: -3, dy: -2)
            points = [over.origin, CGPoint(x: over.maxX, y: over.maxY)]
        case .arrow:
            // From whichever side has room, down and out; up and out if below is the screen's edge.
            let right = size.width - found.maxX >= found.minX
            let head = CGPoint(x: right ? found.maxX + 8 : found.minX - 8, y: found.midY)
            var tail = clamp(CGPoint(x: right ? found.maxX + reach.width : found.minX - reach.width, y: found.maxY + reach.height))
            if found.insetBy(dx: -8, dy: -8).contains(tail) { tail = clamp(CGPoint(x: tail.x, y: found.minY - reach.height)) }
            points = [tail, head]
        case .pin:
            // Its sharper corner on the element's top right, its badge above it; under the top edge, on the element.
            points = [CGPoint(x: min(found.maxX, size.width - CanvasInk.pinSide), y: max(found.minY, CanvasInk.pinSide))]
        case .text:
            guard label?.isEmpty == false else { return nil }
            points = [clamp(CGPoint(x: found.minX, y: found.maxY + 8))]
        case .stroke:
            return nil
        }
        return CanvasMark(
            kind: canvasKind(kind),
            author: .agent,
            points: points.map { CanvasPoint(x: Double($0.x / size.width), y: Double($0.y / size.height), p: 1) },
            text: label,
            id: id
        )
    }

    static func canvasKind(_ kind: Kind) -> CanvasMark.Kind {
        switch kind {
        case .arrow: .arrow
        case .box: .box
        case .ellipse: .ellipse
        case .highlight: .area
        case .text: .text
        case .pin: .note
        case .stroke: .pen
        }
    }

    /// Where a quote's words are in a page: its first exact match that is drawn, else its only drawn folded match
    /// (`foldChar` says how), measured with a detached Range; several folded matches are listed as candidates, never
    /// guessed. Defines `conchQuotes.find(quote)`, which answers `{ range, rect, node, offset }`, `{ ambiguous }` or `{}`.
    /// One rule, embedded by agent ink's finder (`finder`) and by Annotate's page script (`AnnotationScript.source`),
    /// so a quote the user made is one an agent can mark, and conch finds both in the same place.
    ///
    /// It is polled (agent ink every 200 ms, a capture every frame, Annotate on every scroll), so what it reads of the
    /// page is kept in the content world it runs in, between looks: the page's words, and their folded copy once a quote
    /// isn't there exactly, are made once for each version of the document, which a MutationObserver ends at any change to
    /// its nodes or words; a quote not there even folded isn't looked for folded again in that version. Each element's
    /// style is read once for the folding, and a quote is tried in a bounded number of places. On a page of 20,000 text
    /// nodes a quote that isn't there took 1.5 s a look when the folded copy was made every time; it takes under a
    /// millisecond once made, about 20 ms to make.
    public static let quoteFinder = """
        const conchQuotes = globalThis.conchQuoteFinder || (globalThis.conchQuoteFinder = (() => {
            const hidden = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE)$/;
            const blockish = /^(block|flow-root|list-item|flex|grid|table|table-row|table-cell)/;
            // The places a quote is tried in, exact or folded, and the folded matches that make it ambiguous.
            const tries = 20, listed = 5;
            // The page's words, and their folded copy, made once for each version of the document: a change to its nodes or
            // its words, seen by a MutationObserver, makes them again, and forgets which quotes weren't there folded.
            let index = null, missed = new Set(), watched = false;
            try {
                new MutationObserver(() => { index = null; missed = new Set(); })
                    .observe(document.documentElement, { subtree: true, childList: true, characterData: true });
                watched = true;
            } catch (_) {}
            // A resize (an orientation change's included) can switch an element between inline and block by a media query:
            // the folded copy's line breaks, and which quotes weren't in it, are worked out again. A class or a style
            // toggled without one isn't watched: that would end them on every frame of a page animated by inline styles.
            try {
                addEventListener("resize", () => { if (index) index.folded = null; missed = new Set(); }, { passive: true });
            } catch (_) {}
            function build(root) {
                const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
                    acceptNode: (node) => node.nodeType !== 1 ? NodeFilter.FILTER_ACCEPT
                        : hidden.test(node.nodeName) ? NodeFilter.FILTER_REJECT
                        : node.nodeName === "BR" ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_SKIP,
                });
                const nodes = [], starts = [], breaks = [], parts = [];
                let length = 0, broke = false;
                for (let node = walker.nextNode(); node; node = walker.nextNode()) {
                    if (node.nodeType === 1) { broke = true; continue; }
                    nodes.push(node); starts.push(length); breaks.push(broke); parts.push(node.data);
                    length += node.data.length;
                    broke = false;
                }
                return { root, nodes, starts, breaks, text: parts.join(""), folded: null };
            }
            // Where an offset falls; an end on a boundary belongs to the node it ends, not the next one.
            function at(ix, offset, end) {
                const starts = ix.starts;
                let low = 0, high = starts.length - 1;
                while (low < high) {
                    const mid = (low + high + 1) >> 1;
                    if (end ? starts[mid] < offset : starts[mid] <= offset) low = mid; else high = mid - 1;
                }
                return [ix.nodes[low], offset - starts[low]];
            }
            function measure(ix, from, to) {
                const range = document.createRange();
                const [startNode, startOffset] = at(ix, from, false), [endNode, endOffset] = at(ix, to, true);
                range.setStart(startNode, startOffset);
                range.setEnd(endNode, endOffset);
                const rect = range.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0 ? { range, rect, node: startNode, offset: startOffset } : null;
            }
            // One character folded, the page's and the quote's alike: decomposed by compatibility (ﬁ is f and i, Ａ is A, é is
            // e and its accent), lower case without a locale, decomposed again (a capital's small letter may be composed),
            // curly quotes straight, every dash and the minus sign a hyphen, and a final sigma a sigma, the one letter whose
            // lower case hangs on what follows it. A character at a time, so each folded unit maps back to the character it
            // came from; decomposed rather than composed, so a character's accent written apart matches one written in it.
            // Each kind is worked out once.
            const memo = new Map();
            function foldChar(ch) {
                let folded = memo.get(ch);
                if (folded === undefined) {
                    folded = ch.normalize("NFKD").toLowerCase().normalize("NFKD")
                        .replace(/[‘’‚‛]/g, "'").replace(/[“”„‟]/g, '"').replace(/[‐‑‒–—―−]/g, "-").replace(/ς/g, "σ");
                    memo.set(ch, folded);
                }
                return folded;
            }
            // A mark that composes with what is before it: a folded match may not end on one's letter without it.
            const mark = /^\\p{M}/u;
            // Whether folded units `a` and `b` came from the same character of the page's.
            const same = (page, a, b) => page.starts[a] === page.starts[b] && page.ends[a] === page.ends[b];
            // A folded match starts and ends on the page's own characters, never inside one that folded to several: a
            // Hangul syllable's letters (대하 is not in 대한, whose last syllable decomposes to 하 and a final ㄴ), a
            // ligature's. Nor does it end on a letter whose accent, written apart, follows it.
            const whole = (page, first, last) => (first === 0 || !same(page, first - 1, first))
                && (last + 1 >= page.starts.length || !same(page, last, last + 1))
                && !mark.test(page.text.slice(last + 1, last + 2));
            // Folded words into `out`, each folded unit mapped back to the original UTF-16 offsets it came from, any run of
            // spaces one space.
            function emit(out, folded, start, end) {
                for (let k = 0; k < folded.length; k++) {
                    const unit = folded[k];
                    const space = unit === " " || (unit.charCodeAt(0) > 127 && /\\s/.test(unit));
                    if (space && out.space) { out.ends[out.ends.length - 1] = end; continue; }
                    out.space = space;
                    out.parts.push(space ? " " : unit);
                    out.starts.push(start);
                    out.ends.push(end);
                }
            }
            function fold(data, base, out) {
                for (let i = 0; i < data.length;) {
                    const code = data.charCodeAt(i);
                    let width = 1, folded;
                    if (code < 128) folded = code === 32 || (code >= 9 && code <= 13) ? " " : code >= 65 && code <= 90 ? String.fromCharCode(code + 32) : data[i];
                    else {
                        if (code >= 0xd800 && code < 0xdc00 && i + 1 < data.length) width = 2;
                        folded = foldChar(data.slice(i, i + width));
                    }
                    emit(out, folded, base + i, base + i + width);
                    i += width;
                }
            }
            // The block a text node is laid out in: each element's style read once.
            function blockOf(ix, node) {
                const chain = [];
                let element = node.parentElement, found = ix.root;
                while (element && element !== ix.root) {
                    const known = ix.blocks.get(element);
                    if (known !== undefined) { found = known; break; }
                    chain.push(element);
                    if (blockish.test(getComputedStyle(element).display)) { found = element; break; }
                    element = element.parentElement;
                }
                for (const seen of chain) ix.blocks.set(seen, found);
                return found;
            }
            // The page's words folded, with a space where a line breaks between text nodes: another block, or a <br>.
            function folded(ix) {
                if (ix.folded) return ix.folded;
                const out = { parts: [], starts: [], ends: [], space: false };
                ix.blocks = new Map();
                let block = null, parent = null;
                for (let i = 0; i < ix.nodes.length; i++) {
                    const node = ix.nodes[i], start = ix.starts[i];
                    const here = node.parentElement === parent && parent ? block : blockOf(ix, node);
                    if (i && (ix.breaks[i] || here !== block)) emit(out, " ", start, start);
                    block = here;
                    parent = node.parentElement;
                    fold(node.data, start, out);
                }
                ix.blocks = null;
                return (ix.folded = { text: out.parts.join(""), starts: out.starts, ends: out.ends });
            }
            function foldQuote(quote) {
                const out = { parts: [], starts: [], ends: [], space: false };
                fold(quote, 0, out);
                return out.parts.join("").trim();
            }
            // A quote's first exact match that is drawn, else its only drawn folded match; several folded, listed, never guessed.
            function find(quote) {
                const root = document.body || document.documentElement;
                if (!root || !quote) return {};
                if (!index || !watched || index.root !== root) index = build(root);
                const ix = index;
                if (!ix.nodes.length) return {};
                for (let from = ix.text.indexOf(quote), tried = 0; from >= 0 && tried < tries; from = ix.text.indexOf(quote, from + 1), tried++) {
                    const match = measure(ix, from, from + quote.length);
                    if (match) return match;
                }
                // Not in the page's words even folded, in this version of it: not looked for folded again until it changes.
                if (missed.has(quote)) return {};
                const sought = foldQuote(quote);
                if (!sought) return {};
                const page = folded(ix);
                const candidates = [];
                let seen = false;
                for (let from = page.text.indexOf(sought), tried = 0; from >= 0 && tried < tries; from = page.text.indexOf(sought, from + 1), tried++) {
                    if (!whole(page, from, from + sought.length - 1)) continue;
                    seen = true;
                    const match = measure(ix, page.starts[from], page.ends[from + sought.length - 1]);
                    if (!match) continue;
                    candidates.push(match);
                    if (candidates.length === listed) break;
                }
                if (!seen && watched) missed.add(quote);
                if (candidates.length === 1) return candidates[0];
                if (candidates.length > 1) return { ambiguous: candidates.map(({ node, offset, rect }) =>
                    `${node.data.slice(Math.max(0, offset - 20), offset + 40).replace(/\\s+/g, " ").trim()} (${Math.round(rect.left)}, ${Math.round(rect.top)})`) };
                return {};
            }
            return { find };
        })());
        """

    /// Where a selector's element or a quote's words are in a page, run by the Mac and the phone alike. It reads the page
    /// and changes nothing: no element, attribute, style, selection or scroll is touched (but for `scrollBlock`, below),
    /// and the page never sees it: it runs in conch's own content world, whose names the page never sees. A selector is
    /// `querySelector`'s first match; a quote is where `quoteFinder` finds it, and candidates when it finds several.
    /// `scrollBlock`, when supplied, brings that same target into view. The strings are passed as arguments, never
    /// spliced into the source.
    public static let finder = quoteFinder + "\n" + """
        const vv = window.visualViewport;
        const viewport = { left: vv ? vv.offsetLeft : 0, top: vv ? vv.offsetTop : 0, scale: vv ? vv.scale : 1, width: window.innerWidth };
        const found = {}, ambiguous = {};
        for (const [id, how, what] of marks) {
            let rect = null, node = null;
            try {
                if (how === "selector") { node = document.querySelector(what); if (node) rect = node.getBoundingClientRect(); }
                else {
                    const match = conchQuotes.find(what);
                    rect = match.rect; node = match.node && match.node.parentElement;
                    if (match.ambiguous) ambiguous[id] = match.ambiguous;
                }
                if (rect && rect.width > 0 && rect.height > 0 && node && typeof scrollBlock !== "undefined") {
                    node.scrollIntoView({ block: scrollBlock, inline: "nearest", behavior: "instant" });
                }
            } catch (_) {}
            if (rect && rect.width > 0 && rect.height > 0) found[id] = [rect.left, rect.top, rect.width, rect.height];
        }
        return { viewport, found, ambiguous };
        """

    /// What a page says about its own viewport, for turning its client rects into the web view's points.
    public struct Viewport: Equatable, Sendable {
        /// `visualViewport`'s offset into the layout viewport, and its pinch scale.
        public var left: CGFloat
        public var top: CGFloat
        public var scale: CGFloat
        /// `innerWidth`: the layout viewport, in CSS pixels.
        public var width: CGFloat

        public init(left: CGFloat = 0, top: CGFloat = 0, scale: CGFloat = 1, width: CGFloat) {
            self.left = left
            self.top = top
            self.scale = scale
            self.width = width
        }
    }

    /// A `getBoundingClientRect` in the web view's own points, top left: CSS pixels relative to the layout viewport, less
    /// the visual viewport's offset, times its pinch scale and the view's points per CSS pixel (the page zoom).
    public static func viewRect(client: CGRect, viewport: Viewport, viewWidth: CGFloat) -> CGRect {
        guard viewport.width > 0 else { return .null }
        let k = viewport.scale * viewWidth / viewport.width
        return CGRect(x: (client.minX - viewport.left) * k, y: (client.minY - viewport.top) * k, width: client.width * k, height: client.height * k)
    }
}
