import Foundation

/// The script the Workbench runs in a page for an agent's `read`, `click` and `type` (src/browser-workbench.ts), in a
/// content world of conch's own (`contentWorld`): the page never sees it, and its refs (`window.__conchWorkbench`) are
/// invisible to the page's own scripts.
///
/// One string, so the app runs exactly what is tested: test/workbench-script.test.ts reads it from this file and runs it
/// against a page of fake elements, and holds it to the two rules about secrets.
///
/// - A password's value, a hidden field's, and a one-time code's or a card number's (by `autocomplete`) are never read:
///   `read` lists the field with no value at all.
/// - It never types into a password field, however the field is named (a ref, a selector, its label, an element
///   round it): `type` answers `passwordRefusal`, and the field is left as it was. Signing in is the person's, in the
///   tab, where they can see what they type into.
///
/// Called by `callAsyncJavaScript` with `op` ("read", "click", "type", "locate", "locate-field", "focus-field", "keys" or
/// "end-field"), `how` ("ref", "selector", "text" or "auto"), `what`, `text`, `submit` and, for a read, `options`. It
/// answers an object; `{error}` when it can't do what was asked, saying why. A `read` with `how` "selector" reads only
/// the part of the page `what` selects, and says so (`scope`).
///
/// A read of the whole page (`options.whole`, 2026-12-03; an agent had left for Chrome: "Conch's reader cuts long pages
/// short") answers `{json}`, the read as one JSON string, which the app writes to the file the daemon named
/// (`saveRead`): every word and element up to `ceiling`, and what it left out past it (`cut`); the words and elements
/// in open shadow roots, which `innerText` and `querySelectorAll` leave out; the words of frames from the page's own
/// site, and the others by their address (`frames`); the page's images (an `img`'s address, words and natural size, a
/// background's by its element's size; a `data:` address by its kind and length alone); and, with `options.scroll`,
/// the page scrolled to its bottom first and back (`scrolled`). Without `whole`, a read is as before, cut to fit an
/// answer on the socket, for a daemon from before.
///
/// So the user can watch an agent work (2026-10-16): `locate` and `locate-field` find what a click or a type will land
/// on, scroll it into view, and answer only its box, which the app marks over the page; and `type` fills a field in a
/// few visible steps, as typing looks, never more than about a third of a second. Every scroll into view is instant,
/// even on a page that asks for smooth scrolling, so the box answered is where the element is, not where it was.
///
/// So the page sees a person's input, not a script's (2026-11-11, `WorkbenchInput`): `locate` and `locate-field` also
/// answer a `point` inside the element that a click there would reach (nothing drawn over it), and whether the app may
/// press it for real (`native`): not a `<select>`, whose menu would hold the app until it closed, nor a date, colour or
/// file picker. The app then clicks there with real mouse events and, for a type, `focus-field` puts the field's text
/// under the caret, selected, so the real keys that follow replace it, and watches them (`guard`): while the agent types,
/// a key the page would send anywhere but that field (the page moved the caret, to a password say) is stopped before
/// the page has it. `end-field` says whether anything landed; nothing, and the app types with `type` as before. `click`
/// and `type` stay for whatever can't be pressed for real.
public enum WorkbenchScript {
    /// The content world it runs in.
    public static let contentWorld = "conch-workbench"

    /// Said, word for word, when an agent tries to type into a password field.
    public static let passwordRefusal = "agents don't type passwords; sign in yourself in the tab"

    /// What one `read` brings back at most: its words, and how many of each kind of element.
    public static let textMax = 12_000
    public static let linksMax = 150
    public static let buttonsMax = 100
    public static let fieldsMax = 100
    /// The headings a `read` lists, which conch cuts the words into sections by (src/browser-read.ts).
    public static let headingsMax = 60
    /// What a read of the whole page holds at most, for conch's own memory, said when a page reaches it
    /// (src/browser-workbench.ts `BROWSER_READ_CEILING`).
    public static let ceiling = (text: 5_000_000, elements: 25_000, headings: 5_000, images: 5_000)
    /// How long and how far a read scrolls a page that loads more as it is scrolled, at most.
    public static let scrollSeconds = 20.0
    public static let scrollSteps = 150

    /// The file a whole read is written to, `<id>.read.json` in the capture folder (src/browser-workbench.ts
    /// `takeReadFile`); nil for an id that isn't the daemon's shape.
    public static func readFileName(request: String) -> String? {
        PageCapture.fileName(request: request) == nil ? nil : "\(request).read.json"
    }

    /// A whole read, written where the daemon takes it from, its owner's alone: its path, or nil when it couldn't be.
    public static func saveRead(_ json: String, folder: String, name: String) -> String? {
        let path = (folder as NSString).appendingPathComponent(name)
        try? FileManager.default.removeItem(atPath: path)
        guard FileManager.default.createFile(atPath: path, contents: Data(json.utf8), attributes: [.posixPermissions: 0o600]) else { return nil }
        return path
    }

    /// How a type fills its field: this many steps at most, this many milliseconds apart.
    public static let fillSteps = 12
    public static let fillStepMs = 28

    public static let page = #"""
    const W = window, D = document;
    const PASSWORD_REFUSAL = "agents don't type passwords; sign in yourself in the tab";
    const LIMITS = { text: 12000, links: 150, buttons: 100, fields: 100, hidden: 20, headings: 60, bytes: 45000 };
    const CEILING = { text: 5000000, links: 25000, buttons: 25000, fields: 25000, hidden: 20, headings: 5000, images: 5000, value: 10000, frames: 50 };
    const SCROLL = { ms: 20000, steps: 150, wait: 150, settle: 700 };
    const OPTIONS = typeof options === "object" && options ? options : {};
    const FILL = { steps: 12, ms: 28 };
    const KEYS_WAIT_MS = 2000;
    const state = W.__conchWorkbench || (W.__conchWorkbench = { refs: new Map() });
    const fail = (message) => { throw { conchWorkbench: message }; };
    const fold = (value) => String(value == null ? "" : value).replace(/\s+/g, " ").trim();
    const cut = (value, max) => { const text = fold(value); return text.length > max ? text.slice(0, max - 1) + "…" : text; };
    // Words as an agent would type them off a screenshot: the page's typography (an ellipsis, curly quotes, a dash, a
    // zero-width space) as plain keys, in lower case. 2026-11-16: a click on "Save as..." missed a button that said
    // "Save as…".
    const plain = (value) => fold(String(value == null ? "" : value)
        .replace(/[​-‍⁠﻿­]/g, "")
        .replace(/…/g, "...")
        .replace(/[‘’‚‛′ʼ]/g, "'")
        .replace(/[“”„‟″«»]/g, '"')
        .replace(/[‐-―−]/g, "-")).toLowerCase();
    const tag = (el) => String((el && el.tagName) || "").toLowerCase();
    const attr = (el, name) => String((el && el.getAttribute && el.getAttribute(name)) || "");
    const typeOf = (el) => {
        const name = tag(el);
        if (name === "input") return (attr(el, "type") || "text").toLowerCase();
        if (name === "textarea" || name === "select") return name;
        return el && el.isContentEditable ? "contenteditable" : name;
    };
    const autocomplete = (el) => " " + attr(el, "autocomplete").toLowerCase() + " ";
    // A password, by its type or by what the page says it is for; a "show password" toggle turns the type to text.
    const isPassword = (el) => typeOf(el) === "password" || / (current-password|new-password) /.test(autocomplete(el));
    // Whose value is never read: a password's, a hidden field's, a one-time code's, a card's number or code.
    const isSecret = (el) => isPassword(el) || typeOf(el) === "hidden" || / (one-time-code|cc-number|cc-csc) /.test(autocomplete(el));
    const visible = (el) => {
        if (!el || !el.getBoundingClientRect) return false;
        const box = el.getBoundingClientRect();
        if (!box || (box.width <= 0 && box.height <= 0)) return false;
        const style = W.getComputedStyle ? W.getComputedStyle(el) : null;
        return !style || (style.visibility !== "hidden" && style.display !== "none");
    };
    const all = (selector, root) => Array.from((root || D).querySelectorAll(selector));
    // Into view at once, whatever the page's own scroll-behavior: a page that scrolls smoothly would still be on its
    // way when the box is measured, and the mark would land where the element was (58 to 891 points off, measured).
    const reveal = (el) => { if (el.scrollIntoView) el.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" }); };
    // A spot inside the element that a click there reaches: the middle, else the first of a few others nothing is drawn
    // over (a cookie banner, a sticky header). Null when there is none in view, and the app clicks by script instead.
    const SPOTS = [[0.5, 0.5], [0.3, 0.5], [0.7, 0.5], [0.5, 0.3], [0.5, 0.7], [0.15, 0.5], [0.85, 0.5], [0.2, 0.2], [0.8, 0.8], [0.2, 0.8], [0.8, 0.2]];
    const hitAt = (x, y) => {
        let hit = D.elementFromPoint ? D.elementFromPoint(x, y) : null;
        while (hit && hit.shadowRoot && hit.shadowRoot.elementFromPoint) {
            const inner = hit.shadowRoot.elementFromPoint(x, y);
            if (!inner || inner === hit) break;
            hit = inner;
        }
        return hit;
    };
    const pointIn = (el) => {
        const box = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        if (!box || box.width < 1 || box.height < 1) return null;
        const width = W.innerWidth || (D.documentElement && D.documentElement.clientWidth) || 0;
        const height = W.innerHeight || (D.documentElement && D.documentElement.clientHeight) || 0;
        for (const spot of SPOTS) {
            const x = box.left + box.width * spot[0], y = box.top + box.height * spot[1];
            if (x < 0 || y < 0 || x >= width || y >= height) continue;
            const hit = hitAt(x, y);
            if (hit && (hit === el || (el.contains && el.contains(hit)) || (tag(hit) === "label" && hit.control === el))) return [x, y];
        }
        return null;
    };
    // What the app may press for real: not a menu or a picker, which open a window of the app's own.
    const PICKERS = ["color", "date", "datetime-local", "month", "week", "time", "file"];
    const pressable = (el) => {
        const name = tag(el);
        if (name === "select" || name === "option" || name === "optgroup" || name === "datalist") return false;
        if (name === "input" && PICKERS.indexOf(typeOf(el)) >= 0) return false;
        if (name === "label" && el.control && !pressable(el.control)) return false;
        return true;
    };
    const LINKS = "a[href]";
    const BUTTONS = 'button, [role="button"], input[type="submit"], input[type="button"], input[type="reset"], input[type="image"], summary';
    const FIELDS = 'input, textarea, select, [contenteditable="true"], [contenteditable=""]';
    const HEADINGS = 'h1, h2, h3, h4, [role="heading"]';
    const CLICKABLE = LINKS + ", " + BUTTONS + ', [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="checkbox"], [role="radio"], [role="switch"], label, [onclick]';
    const BUTTON_TYPES = ["submit", "button", "reset", "image"];
    const UNTYPABLE = BUTTON_TYPES.concat(["checkbox", "radio", "file", "hidden", "range", "color"]);
    const editable = (el) => {
        const type = typeOf(el);
        if (tag(el) === "input") return UNTYPABLE.indexOf(type) < 0;
        return type === "textarea" || type === "select" || type === "contenteditable";
    };
    const labelOf = (el) => {
        for (const label of Array.from(el.labels || [])) {
            const words = cut(label.innerText || label.textContent, 120);
            if (words) return words;
        }
        const aria = attr(el, "aria-label");
        if (aria) return cut(aria, 120);
        const by = attr(el, "aria-labelledby");
        if (by) {
            const words = by.split(/\s+/).map((id) => { const named = D.getElementById(id); return named ? named.innerText || named.textContent : ""; }).join(" ");
            if (fold(words)) return cut(words, 120);
        }
        return cut(attr(el, "placeholder") || attr(el, "title"), 120);
    };
    const wordsOf = (el) => {
        const own = cut(el.innerText || el.textContent, 120);
        if (own) return own;
        if (tag(el) === "input" && !isSecret(el)) {
            const said = attr(el, "value") || attr(el, "aria-label") || attr(el, "title") || attr(el, "alt");
            if (said) return cut(said, 120);
        }
        const aria = attr(el, "aria-label") || attr(el, "title");
        if (aria) return cut(aria, 120);
        const image = el.querySelector ? el.querySelector("img") : null;
        return image ? cut(attr(image, "alt"), 120) : "";
    };
    const describe = (el) => {
        const name = tag(el);
        const kind = name === "a" ? "link" : name === "button" || BUTTON_TYPES.indexOf(typeOf(el)) >= 0 || attr(el, "role") === "button" ? "button" : editable(el) ? "field" : name;
        const words = kind === "field" ? labelOf(el) || attr(el, "name") : wordsOf(el);
        return words ? kind + ' "' + cut(words, 80) + '"' : kind;
    };

    // The element a command names: a ref from the last read, a selector, or visible words (a field's by its label).
    const byRef = (ref) => {
        const el = state.refs.get(ref);
        if (!el) fail("there's no " + ref + " on this page; read it again (browser_read) for fresh refs");
        if (el.isConnected === false) fail(ref + " is gone from the page (it changed); read it again for fresh refs");
        return el;
    };
    const bySelector = (selector, quiet) => {
        let el = null;
        try { el = D.querySelector(selector); } catch (_) { if (quiet) return null; fail('"' + selector + "\" isn't a valid CSS selector"); }
        if (!el && !quiet) fail('nothing on the page matches "' + selector + '"');
        return el;
    };
    // Words on the page that no link, button or the like says (a menu's row drawn as a plain div, its click heard by a
    // listener round it): the innermost visible element that says them all, or the clickable one it sits in. A click
    // there reaches whatever listens, as a person's would. Only branches that hold the words are walked.
    const UNSAID = ["script", "style", "noscript", "template"];
    const sayer = (wanted) => {
        const root = D.body || D.documentElement;
        const holds = (el) => UNSAID.indexOf(tag(el)) < 0 && plain(el.textContent).indexOf(wanted) >= 0;
        const innermost = [];
        const walk = (el) => {
            const inner = Array.from(el.children || []).filter(holds);
            if (inner.length) inner.forEach(walk);
            else if (el !== root && visible(el)) innermost.push(el);
        };
        if (!root || !wanted || !holds(root)) return null;
        walk(root);
        const found = innermost.find((el) => plain(el.textContent) === wanted) || innermost.find((el) => plain(el.textContent).startsWith(wanted)) || innermost[0];
        if (!found) return null;
        const up = found.closest ? found.closest(CLICKABLE) : null;
        return up && visible(up) ? up : found;
    };
    const byWords = (words, field, quiet) => {
        const wanted = plain(words);
        const pool = all(field ? FIELDS : CLICKABLE).filter((el) => visible(el) && (!field || typeOf(el) !== "hidden"));
        const said = (el) => plain(field ? labelOf(el) || attr(el, "name") : wordsOf(el));
        const found = pool.find((el) => said(el) === wanted) || pool.find((el) => said(el).startsWith(wanted)) || pool.find((el) => said(el).indexOf(wanted) >= 0)
            || (field ? null : sayer(wanted));
        if (!found && !quiet) fail("nothing " + (field ? "you can type in is labelled" : "you can click says") + ' "' + cut(words, 80) + '"');
        return found || null;
    };
    const target = (field) => {
        if (how === "ref") return byRef(what);
        if (how === "selector") return bySelector(what, false);
        if (how === "text") return byWords(what, field, false);
        if (/^e\d+$/.test(what) && state.refs.has(what)) return byRef(what);
        const found = bySelector(what, true) || byWords(what, field, true);
        if (!found) fail('nothing on the page is "' + cut(what, 80) + '": not a ref from browser_read, a selector that matches, or words on the page');
        return found;
    };

    // 2026-11-11: a read of one part of the page (`how` "selector", the agent's --selector) brings back that part's
    // words and the elements inside it, each with the ref a whole read gives it: refs are numbered over the whole page
    // either way, so a ref from one read never names a different element after the other. Its headings let conch cut
    // the words into sections (src/browser-read.ts); a whole read averaged 8.6 KB in agents' context, most of it the
    // words and links of parts they never asked about.
    const tidy = (text) => String(text == null ? "" : text).replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
    // The node above this one, out of a shadow root to its host.
    const up = (node) => { const parent = node && node.parentNode; return parent && parent.nodeType === 11 && parent.host ? parent.host : parent; };
    // An element as a note names it: its tag, and its id or first class.
    const named = (el) => tag(el) + (el.id ? "#" + el.id : el.classList && el.classList[0] ? "." + el.classList[0] : "");
    // 2026-12-03: every open shadow root on the page, nested ones too: a page's components, whose words innerText leaves
    // out and whose elements querySelectorAll doesn't reach. A closed one can't be seen from a script at all.
    const shadowRoots = () => {
        const found = [];
        const visit = (root) => {
            const elements = root.querySelectorAll("*");
            for (let i = 0; i < elements.length; i++) { const shadow = elements[i].shadowRoot; if (shadow) { found.push(shadow); visit(shadow); } }
        };
        visit(D);
        return found;
    };
    // A part of the page's words as they show, its shadow roots' included: innerText for each subtree with none in it,
    // and a walk of the rest, a host by its shadow root and a slot by what is put in it.
    const composedText = (top, roots) => {
        const onPath = new Set();
        for (const shadow of roots) {
            for (let node = shadow.host; node && !onPath.has(node); node = up(node)) onPath.add(node);
            for (const slot of all("slot", shadow)) {
                if (!slot.assignedNodes || !slot.assignedNodes({ flatten: true }).length) continue;
                for (let node = slot; node && !onPath.has(node); node = up(node)) onPath.add(node);
            }
        }
        if (!onPath.has(top) && !top.shadowRoot) return top.innerText || top.textContent || "";
        const pieces = [];
        const walk = (node) => {
            let kids = node.childNodes;
            if (node.shadowRoot) kids = node.shadowRoot.childNodes;
            else if (tag(node) === "slot" && node.assignedNodes) { const given = node.assignedNodes({ flatten: true }); if (given.length) kids = given; }
            for (const kid of Array.from(kids || [])) {
                if (kid.nodeType === 3) { if (kid.data.trim()) pieces.push(kid.data); continue; }
                if (kid.nodeType !== 1 || UNSAID.indexOf(tag(kid)) >= 0) continue;
                const style = W.getComputedStyle ? W.getComputedStyle(kid) : null;
                const display = style ? String(style.display) : "block";
                if (display === "none") continue;
                const block = display !== "contents" && !/^inline/.test(display);
                if (block) pieces.push("\n");
                if (onPath.has(kid) || kid.shadowRoot || tag(kid) === "slot") walk(kid);
                else if (tag(kid) === "br") pieces.push("\n");
                else pieces.push(kid.innerText || "");
                if (block) pieces.push("\n");
            }
        };
        walk(top);
        return pieces.join("");
    };
    // An image's address as a read carries it: whole, or a data: one by its kind and length alone.
    const addressOf = (src) => {
        if (!/^data:/i.test(src)) return { src };
        const comma = src.indexOf(",");
        return { src: src.slice(0, comma > 0 ? Math.min(comma, 100) : 100), dataChars: src.length };
    };
    const BACKGROUND = /url\(\s*(["']?)(.*?)\1\s*\)/g;
    const pause = (ms) => new Promise((resolve) => W.setTimeout(resolve, ms));
    // 2026-12-03: a page that loads more as it is scrolled (a feed, lazy pictures), read with it loaded: scrolled to its
    // bottom most of a screen at a time, waiting at the bottom for it to grow, until it stops or the time or the steps
    // run out, then put back where it was. The window, or the largest box that scrolls when the window doesn't.
    const scrollThrough = async () => {
        const started = Date.now();
        const page = D.scrollingElement || D.documentElement;
        let box = null;
        if (page.scrollHeight <= (W.innerHeight || 0) + 4) {
            let area = 0;
            for (const el of all("*")) {
                if (el.scrollHeight <= el.clientHeight + 40 || el.clientHeight < 100) continue;
                if (!/(auto|scroll|overlay)/.test(String(W.getComputedStyle(el).overflowY))) continue;
                if (el.clientWidth * el.clientHeight > area) { area = el.clientWidth * el.clientHeight; box = el; }
            }
            if (!box) return { steps: 0, from: page.scrollHeight, to: page.scrollHeight, stopped: "none" };
        }
        const height = () => (box || page).scrollHeight;
        const top = () => (box ? box.scrollTop : W.scrollY || page.scrollTop || 0);
        const view = () => (box ? box.clientHeight : W.innerHeight || page.clientHeight || 600);
        const go = (y) => {
            if (box) { if (box.scrollTo) box.scrollTo({ top: y, behavior: "instant" }); else box.scrollTop = y; }
            else W.scrollTo({ top: y, left: W.scrollX || 0, behavior: "instant" });
        };
        const back = top(), from = height();
        let steps = 0, stopped = "end";
        for (;;) {
            if (Date.now() - started > SCROLL.ms) { stopped = "time"; break; }
            if (steps >= SCROLL.steps) { stopped = "steps"; break; }
            const at = top();
            if (at + view() < height() - 2) {
                go(at + Math.max(100, Math.floor(view() * 0.9)));
                steps++;
                await pause(SCROLL.wait);
                if (top() > at) continue;
            }
            // At the bottom, or it won't go further: time for more to load, then on if it did. A page loads when it
            // gets to it (the network, a busy Mac), so it is asked a few times before the bottom is taken for the end.
            const was = height();
            let grew = false;
            for (let tries = 0; tries < 5 && !grew; tries++) { await pause(SCROLL.settle); grew = height() > was + 2; }
            if (!grew) break;
        }
        const said = { steps, from, to: height(), stopped };
        go(back);
        if (box) said.box = named(box);
        return said;
    };

    // 2026-11-11: a read of one part of the page (`how` "selector", the agent's --selector) brings back that part's
    // words and the elements inside it, each with the ref a whole read gives it: refs are numbered over the whole page
    // either way, so a ref from one read never names a different element after the other. Its headings let conch cut
    // the words into sections (src/browser-read.ts); a whole read averaged 8.6 KB in agents' context, most of it the
    // words and links of parts they never asked about. 2026-12-03: `whole`, all of it (see the top).
    const read = async (whole) => {
        const scrolled = whole && OPTIONS.scroll === true ? await scrollThrough() : undefined;
        const scope = how === "selector" && what ? bySelector(what, false) : null;
        const roots = whole ? shadowRoots() : [];
        const every = (selector) => { const found = all(selector); for (const root of roots) for (const el of all(selector, root)) found.push(el); return found; };
        const inside = (el) => {
            if (!scope || scope === el || (scope.contains && scope.contains(el))) return true;
            for (let node = up(el); roots.length && node; node = up(node)) if (node === scope) return true;
            return false;
        };
        const limits = whole ? CEILING : LIMITS;
        const cutBy = {};
        state.refs = new Map();
        let next = 0;
        const ref = (el) => { const name = "e" + (++next); state.refs.set(name, el); return name; };
        let truncated = false;
        // 2026-11-17: every element of a kind gets its ref, and a read lists those in its part up to the kind's limit,
        // the ones on screen first, and says when it left some out. Numbering used to stop at the limit, so on a page
        // with more than 100 buttons a menu just opened at the end of it had none: not in a read, a find, or a read
        // of the menu alone.
        const width = W.innerWidth || 0, height = W.innerHeight || 0;
        const onScreen = (el) => { const box = el.getBoundingClientRect(); return box.top + box.height > 0 && box.left + box.width > 0 && box.top < height && box.left < width; };
        const pick = (kind, selector, keep) => {
            const found = [];
            for (const el of every(selector)) if (keep(el)) { const name = ref(el); if (inside(el)) found.push([el, name]); }
            const limit = limits[kind];
            if (found.length <= limit) return found;
            truncated = true;
            if (whole) { cutBy[kind] = found.length; return found.slice(0, limit); }
            const kept = new Set(found.filter(([el]) => onScreen(el)).slice(0, limit));
            for (const one of found) { if (kept.size >= limit) break; kept.add(one); }
            return found.filter((one) => kept.has(one));
        };
        const links = pick("links", LINKS, visible).map(([el, name]) => {
            const href = String(el.href || "");
            const link = { ref: name, text: wordsOf(el) };
            if (/^https?:/i.test(href)) link.href = href;
            return link;
        });
        const buttons = pick("buttons", BUTTONS, visible).map(([el, name]) => ({ ref: name, text: wordsOf(el) }));
        const fields = [], headings = [];
        let hidden = 0;
        const fieldLike = (el) => { const type = typeOf(el); return BUTTON_TYPES.indexOf(type) < 0 && (type === "hidden" ? ++hidden <= LIMITS.hidden : visible(el)); };
        const valueOf = (value) => {
            const all = String(value == null ? "" : value);
            return all.length > limits.value ? { value: all.slice(0, limits.value), valueChars: all.length } : { value: all };
        };
        for (const [el, name] of pick("fields", FIELDS, fieldLike)) {
            const type = typeOf(el);
            const field = { ref: name, type, label: labelOf(el), name: cut(attr(el, "name") || attr(el, "id"), 120) };
            if (el.disabled) field.disabled = true;
            if (isSecret(el)) field.secret = true;
            else if (type === "checkbox" || type === "radio") field.checked = Boolean(el.checked);
            else if (type === "select") { const chosen = el.selectedOptions && el.selectedOptions[0]; field.value = chosen ? cut(chosen.text || chosen.value, 200) : ""; }
            else if (!whole && type === "contenteditable") field.value = cut(el.innerText || el.textContent, 500);
            else if (!whole) field.value = String(el.value == null ? "" : el.value).slice(0, 500);
            else Object.assign(field, valueOf(type === "contenteditable" ? el.innerText || el.textContent : el.value));
            fields.push(field);
        }
        let headingCount = 0;
        for (const el of every(HEADINGS)) {
            if (!visible(el) || !inside(el)) continue;
            const words = cut(el.innerText || el.textContent, 120);
            if (!words) continue;
            if (++headingCount > limits.headings) { if (!whole) break; continue; }
            const level = /^h[1-6]$/.test(tag(el)) ? Number(tag(el).slice(1)) : Math.min(6, Math.max(1, Number(attr(el, "aria-level")) || 2));
            headings.push({ level, text: words });
        }
        if (whole && headingCount > limits.headings) cutBy.headings = headingCount;
        const body = scope || D.body || D.documentElement;
        let text = tidy(body ? (whole ? composedText(body, roots) : body.innerText || body.textContent) : "");
        const page = { text, links, buttons, fields, headings };
        if (scope) page.scope = what;
        if (whole) {
            // The pictures: an img by its address as shown (srcset's pick), its words and its natural size; an element
            // drawn with a background picture by its size on the page. Refs after every link, button and field's.
            const images = [];
            let imageCount = 0;
            const keep = (image) => { if (++imageCount <= limits.images) images.push(image); };
            for (const el of every("img")) {
                const src = String(el.currentSrc || el.src || "");
                if (!src) continue;
                const name = ref(el);
                if (!inside(el)) continue;
                const image = Object.assign({ ref: name }, addressOf(src), { alt: cut(attr(el, "alt"), 300), width: el.naturalWidth || 0, height: el.naturalHeight || 0 });
                if (!visible(el)) image.shown = false;
                keep(image);
            }
            for (const el of every("*")) {
                const value = W.getComputedStyle ? String(W.getComputedStyle(el).backgroundImage || "") : "";
                if (value.indexOf("url(") < 0) continue;
                const box = el.getBoundingClientRect();
                if (box.width < 8 || box.height < 8) continue;
                const name = ref(el);
                if (!inside(el)) continue;
                BACKGROUND.lastIndex = 0;
                for (let match = BACKGROUND.exec(value); match; match = BACKGROUND.exec(value)) {
                    if (match[2]) keep(Object.assign({ ref: name }, addressOf(match[2]), { width: Math.round(box.width), height: Math.round(box.height), kind: "background" }));
                }
            }
            if (imageCount > limits.images) cutBy.images = imageCount;
            page.images = images;
            // Frames: one from the page's own site has its words after the page's, under its address, with no refs (a
            // click there would land somewhere else); one from another site can't be reached from here, and is named.
            const frames = [], frameWords = [];
            for (const el of every("iframe, frame")) {
                if (frames.length >= CEILING.frames) break;
                if (!inside(el) || !visible(el)) continue;
                const box = el.getBoundingClientRect();
                if (box.width < 2 || box.height < 2) continue;
                const src = String(el.src || "") || (attr(el, "srcdoc") ? "about:srcdoc" : "");
                let doc = null;
                try { doc = el.contentDocument; } catch (_) { doc = null; }
                if (!doc) { frames.push({ src, read: false }); continue; }
                const said = tidy(doc.body ? doc.body.innerText || doc.body.textContent : "");
                if (!said) continue;
                frames.push({ src, read: true });
                frameWords.push("[frame " + (src || "about:blank") + "]\n" + said);
            }
            if (frameWords.length) page.text = text = text + "\n\n" + frameWords.join("\n\n");
            if (frames.length) page.frames = frames;
            if (text.length > limits.text) { cutBy.text = text.length; page.text = text.slice(0, limits.text); }
            if (Object.keys(cutBy).length) page.cut = cutBy;
            if (scrolled) page.scrolled = scrolled;
            return { json: JSON.stringify(page) };
        }
        if (text.length > LIMITS.text) { page.text = text = text.slice(0, LIMITS.text); truncated = true; }
        // Inside one control frame with room to spare: the words give way first, then the longest lists.
        const bytes = () => new TextEncoder().encode(JSON.stringify(page)).length;
        for (let rounds = 0; rounds < 40 && bytes() > LIMITS.bytes; rounds++) {
            truncated = true;
            if (page.text.length > 2000) { page.text = page.text.slice(0, Math.floor(page.text.length / 2)); continue; }
            const longest = [links, buttons, fields].sort((a, b) => b.length - a.length)[0];
            if (longest.length <= 10) break;
            longest.length = Math.floor(longest.length * 0.7);
        }
        if (truncated) page.truncated = true;
        return page;
    };

    const click = () => {
        const el = target(false);
        reveal(el);
        const box = el.getBoundingClientRect ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
        const at = { bubbles: true, cancelable: true, composed: true, view: W, button: 0, buttons: 1, clientX: box.left + box.width / 2, clientY: box.top + box.height / 2 };
        const Pointer = W.PointerEvent || W.MouseEvent;
        el.dispatchEvent(new Pointer("pointerdown", at));
        el.dispatchEvent(new W.MouseEvent("mousedown", at));
        if (el.focus) el.focus();
        el.dispatchEvent(new Pointer("pointerup", Object.assign({}, at, { buttons: 0 })));
        el.dispatchEvent(new W.MouseEvent("mouseup", Object.assign({}, at, { buttons: 0 })));
        el.click();
        return { clicked: describe(el) };
    };

    // The field a type is aimed at: a label, or something round the field, names the field it is for, or the first one
    // inside it. A password field, however it was named, is refused here, before anything is marked or typed.
    const fieldTarget = () => {
        let el = target(true);
        if (tag(el) === "label" && el.control) el = el.control;
        if (!editable(el) && !isPassword(el)) {
            const inside = el.querySelectorAll ? all("input, textarea, select", el).find((field) => typeOf(field) !== "hidden") : null;
            if (inside) el = inside;
        }
        if (isPassword(el)) fail(PASSWORD_REFUSAL);
        return el;
    };

    // Where a click or a type will land, for the app to mark and to press: scrolled into view, its box, a spot a click
    // reaches, whether it may be pressed for real, and what it is. Never a field's value.
    const locate = (field) => {
        const el = field ? fieldTarget() : target(false);
        reveal(el);
        const box = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
        const kind = typeOf(el);
        const native = pressable(el) && (!field || (editable(el) && kind !== "select" && !el.disabled && !el.readOnly));
        const found = { box: box ? [box.left, box.top, box.width, box.height] : [0, 0, 0, 0], native, what: describe(el) };
        const point = native ? pointIn(el) : null;
        if (point) found.point = point;
        if (field) found.singleLine = kind !== "textarea" && kind !== "contenteditable";
        return found;
    };

    // While an agent's real keys go to a field: a key the page would send anywhere else is stopped before the page has
    // it, in the capture phase at the window, the first place it goes. Installed once a page, in conch's world alone.
    // Each key down and up is counted on its way from `focus-field` on (`keys`), the field's end too: a Return to submit
    // comes after `end-field`, and is counted so the app can wait for it before the next typing starts its count.
    const guard = () => {
        if (state.guarded) return;
        state.guarded = true;
        const stray = (event) => {
            if (!event.isTrusted) return;
            if (state.counting && (event.type === "keydown" || event.type === "keyup")) {
                state.keys = (state.keys || 0) + 1;
                const waiting = state.waiting || [];
                state.waiting = waiting.filter((wait) => wait.wanted > state.keys);
                waiting.filter((wait) => wait.wanted <= state.keys).forEach((wait) => wait.answer());
            }
            const field = state.typing;
            if (!field) return;
            const path = event.composedPath ? event.composedPath() : [event.target];
            if (path.indexOf(field) >= 0) return;
            state.strayed = true;
            event.preventDefault();
            event.stopImmediatePropagation();
        };
        for (const type of ["keydown", "keypress", "beforeinput", "keyup"]) W.addEventListener(type, stray, true);
    };
    const valueOf = (el) => typeOf(el) === "contenteditable" ? String(el.innerText || el.textContent || "") : String(el.value == null ? "" : el.value);

    // The field an agent's real keys are about to type into: the caret in it (the app's real click put it there, or
    // here, when the click landed on its label), its text selected so the keys replace it, and the guard on.
    const focusField = () => {
        const el = fieldTarget();
        if (!editable(el) || typeOf(el) === "select") fail(describe(el) + " isn't a field you can type in");
        if (el.disabled || el.readOnly) fail(describe(el) + " is " + (el.disabled ? "disabled" : "read-only"));
        if (D.activeElement !== el && el.focus) el.focus();
        if (typeOf(el) === "contenteditable") {
            const selection = W.getSelection ? W.getSelection() : null;
            if (selection && D.createRange) { const range = D.createRange(); range.selectNodeContents(el); selection.removeAllRanges(); selection.addRange(range); }
        } else {
            try { el.select(); } catch (_) {}
        }
        guard();
        state.typing = el;
        state.strayed = false;
        state.before = valueOf(el);
        (state.waiting || []).forEach((wait) => wait.answer());
        state.keys = 0;
        state.waiting = [];
        state.counting = true;
        return { ready: true };
    };

    // Once the page has heard `what` key downs and ups since `focus-field`, or after KEYS_WAIT_MS however many: how many.
    // WebKit hands a page one key at a time, the next when it is done with the last, but text an input method commits
    // goes in at once, so the app asks here before it puts text in after keys, before `end-field`, and after a Return.
    const keys = () => new Promise((resolve) => {
        const answer = () => resolve({ keys: state.keys || 0 });
        if (!state.counting || (state.keys || 0) >= Number(what)) return answer();
        const wait = { wanted: Number(what), answer };
        state.waiting.push(wait);
        W.setTimeout(() => { state.waiting = state.waiting.filter((other) => other !== wait); answer(); }, KEYS_WAIT_MS);
    });

    // The keys are done: the guard off, and whether anything landed in the field (never what), and whether the page
    // tried to send a key elsewhere.
    const endField = () => {
        const el = state.typing;
        state.typing = null;
        if (!el) return { changed: false, strayed: false };
        return { changed: valueOf(el) !== state.before, strayed: Boolean(state.strayed), typed: describe(el) };
    };

    const type = async () => {
        const el = fieldTarget();
        if (!editable(el)) fail(describe(el) + " isn't a field you can type in");
        if (el.disabled || el.readOnly) fail(describe(el) + " is " + (el.disabled ? "disabled" : "read-only"));
        reveal(el);
        if (el.focus) el.focus();
        const kind = typeOf(el);
        if (kind === "select") {
            const wanted = fold(text).toLowerCase();
            const options = Array.from(el.options || []);
            const option = options.find((o) => fold(o.text).toLowerCase() === wanted || String(o.value).toLowerCase() === wanted)
                || options.find((o) => fold(o.text).toLowerCase().indexOf(wanted) >= 0);
            if (!option) fail(describe(el) + ' has no option "' + cut(text, 60) + '"');
            el.value = option.value;
        } else if (kind === "contenteditable") {
            const selection = W.getSelection ? W.getSelection() : null;
            if (selection && D.createRange) { const range = D.createRange(); range.selectNodeContents(el); selection.removeAllRanges(); selection.addRange(range); }
            if (!(D.execCommand && D.execCommand("insertText", false, text))) el.textContent = text;
        } else {
            // The element's own setter, so a page that watches its fields (React) hears the change as typing.
            const prototype = kind === "textarea" ? W.HTMLTextAreaElement.prototype : W.HTMLInputElement.prototype;
            const property = Object.getOwnPropertyDescriptor(prototype, "value");
            const put = (value) => { if (property && property.set) property.set.call(el, value); else el.value = value; };
            // In steps the user can watch fill, each heard as typing; the whole of it lands last.
            const steps = typeof W.setTimeout === "function" ? Math.min(text.length, FILL.steps) : 1;
            for (let step = 1; step < steps; step++) {
                put(text.slice(0, Math.ceil(text.length * step / steps)));
                el.dispatchEvent(new W.Event("input", { bubbles: true, composed: true }));
                await new Promise((resolve) => W.setTimeout(resolve, FILL.ms));
            }
            put(text);
        }
        el.dispatchEvent(new W.Event("input", { bubbles: true, composed: true }));
        el.dispatchEvent(new W.Event("change", { bubbles: true }));
        if (!submit) return { typed: describe(el) };
        const key = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true, composed: true };
        const unhandled = el.dispatchEvent(new W.KeyboardEvent("keydown", key));
        el.dispatchEvent(new W.KeyboardEvent("keypress", key));
        el.dispatchEvent(new W.KeyboardEvent("keyup", key));
        if (unhandled && el.form && kind !== "textarea") {
            if (el.form.requestSubmit) el.form.requestSubmit(); else el.form.submit();
        }
        return { typed: describe(el), submitted: true };
    };

    try {
        if (op === "read") return await read(OPTIONS.whole === true);
        if (op === "click") return click();
        if (op === "type") return await type();
        if (op === "locate") return locate(false);
        if (op === "locate-field") return locate(true);
        if (op === "focus-field") return focusField();
        if (op === "end-field") return endField();
        if (op === "keys") return await keys();
        return { error: "conch's browser has no " + String(op) };
    } catch (thrown) {
        if (thrown && typeof thrown.conchWorkbench === "string") return { error: thrown.conchWorkbench };
        throw thrown;
    }
    """#
}
