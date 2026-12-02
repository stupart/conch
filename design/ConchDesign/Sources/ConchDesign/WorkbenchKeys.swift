#if os(macOS)
import AppKit
import WebKit

/// An agent's typing handed to a tab's web view (`WorkbenchInput`'s strokes), reaching the page in the order it is typed.
///
/// WebKit hands a page one key at a time: a key given to the view waits in WebKit's own queue until the page is done
/// with the key before it. Text put in as an input method commits it (`insertText`, for what no key types: é, an emoji)
/// doesn't wait in that queue; it goes to the page at once. So on a page slow over a key (a search box that filters as
/// it is typed), the keys after that one were still queued when the text went in ahead of them: "Jo é" was typed
/// "Joé " (2026-12-02, first seen as a test that failed under load). Each key event given to the view is counted here
/// and the page counts each it hears (`WorkbenchScript`'s "keys"), and text, and the end of typing, wait until the page
/// has heard every key before them. A key costs what it did; text after keys costs a round trip to the page.
///
/// A page that keeps its keys from conch's world (its own listener first, stopping them; the caret gone into a frame)
/// never says it heard them all, and each wait would run its whole length again. So the first wait that comes back
/// short is the last of that typing: at most one, and its order is the page's to keep from there.
@MainActor
public final class WorkbenchKeys {
    /// The longest the app waits for the page's answer, a little past the script's own `KEYS_WAIT_MS`: a page whose
    /// main thread hangs never answers at all.
    public static let pageWait: TimeInterval = 2.5

    private let view: WKWebView
    private let window: NSWindow
    private let world: WKContentWorld
    private var shifted = false
    /// Key events given to the view since `focus-field`, each a `keydown` or a `keyup` to the page.
    private var sent = 0
    /// How many of them the page has said it heard.
    private var heard = 0
    /// Whether to wait for the page at all: not after a wait that came back short.
    private var waits = true

    /// Keys for the field `focus-field` readied in `view`'s page, whose script runs in conch's world, `world`.
    public init(view: WKWebView, window: NSWindow, world: WKContentWorld) {
        self.view = view
        self.window = window
        self.world = world
    }

    /// The strokes, in order: each key held a third of `gap`, then `gap` to the next, each a little uneven by `unit` (0 to
    /// 1, `WorkbenchInput.jittered`). Stops before a stroke when `stop` says so, and returns once the page has heard
    /// every key.
    public func strike(_ strokes: [WorkbenchInput.Stroke], gap: TimeInterval, unit: () -> Double = { .random(in: 0...1) },
                       stop: () -> Bool = { false }) async {
        for stroke in strokes {
            if stop() { break }
            switch stroke {
            case let .key(character, unshifted, keyCode, shift):
                down(character, unshifted: unshifted, keyCode: keyCode, shift: shift)
                await pause(WorkbenchInput.jittered(gap / 3, unit: unit()))
                up(character, unshifted: unshifted, keyCode: keyCode, shift: shift)
            case let .text(text):
                await insert(text)
            }
            await pause(WorkbenchInput.jittered(gap, unit: unit()))
        }
        shift(false)
        await landed()
    }

    /// A key pressed, Shift down first when it needs it and up when it doesn't.
    public func down(_ character: String, unshifted: String, keyCode: UInt16, shift needsShift: Bool) {
        shift(needsShift)
        guard let event = WorkbenchInput.keyEvent(.keyDown, character: character, unshifted: unshifted, keyCode: keyCode,
                                                  shift: needsShift, window: window) else { return }
        view.keyDown(with: event)
        sent += 1
    }

    /// The key let go.
    public func up(_ character: String, unshifted: String, keyCode: UInt16, shift needsShift: Bool) {
        guard let event = WorkbenchInput.keyEvent(.keyUp, character: character, unshifted: unshifted, keyCode: keyCode,
                                                  shift: needsShift, window: window) else { return }
        view.keyUp(with: event)
        sent += 1
    }

    /// Text as an input method commits it (`beforeinput` and `input`, trusted, no key), once the keys before it are in.
    public func insert(_ text: String) async {
        shift(false)
        await landed()
        view.insertText(text)
    }

    /// Until the page has heard every key event given to the view so far: at once when it has, a round trip to the page
    /// when nothing is queued, and never longer than `pageWait`. A wait that comes back short (the script's wait ran out,
    /// the page didn't answer, or it navigated and counts nothing) is the last of this typing.
    public func landed() async {
        guard waits, heard < sent else { return }
        let wanted = sent
        let arguments: [String: Any] = ["op": "keys", "how": "", "what": String(wanted), "text": "", "submit": false]
        let answer = await WorkbenchScript.run(in: view, world: world, arguments: arguments, within: Self.pageWait)
        if let said = (try? answer?.get() as? [String: Any])?["keys"] as? Int, said >= wanted {
            heard = wanted
        } else {
            waits = false
        }
    }

    private func shift(_ down: Bool) {
        guard shifted != down else { return }
        shifted = down
        guard let event = WorkbenchInput.shiftEvent(down: down, window: window) else { return }
        view.flagsChanged(with: event)
        sent += 1
    }

    private func pause(_ seconds: TimeInterval) async {
        try? await Task.sleep(nanoseconds: UInt64(max(0, seconds) * 1_000_000_000))
    }
}

public extension WorkbenchScript {
    /// The script run in `view`'s main frame, in conch's world: its answer, or its failure, or nil when it hasn't
    /// answered within `seconds` (a page that hangs its own main thread), which leaves it to answer no one.
    @MainActor
    static func run(in view: WKWebView, world: WKContentWorld, arguments: [String: Any],
                    within seconds: TimeInterval) async -> Result<Any, Error>? {
        await withCheckedContinuation { continuation in
            let once = Once()
            view.callAsyncJavaScript(page, arguments: arguments, in: nil, in: world) { result in
                if once.first() { continuation.resume(returning: result) }
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + seconds) {
                if once.first() { continuation.resume(returning: nil) }
            }
        }
    }
}

/// True the first time it is asked, on the main thread: one answer to a continuation from whichever comes first.
private final class Once: @unchecked Sendable {
    private var asked = false
    func first() -> Bool {
        defer { asked = true }
        return !asked
    }
}
#endif
