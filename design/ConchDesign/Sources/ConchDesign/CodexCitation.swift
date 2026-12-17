import Foundation

/// A Codex reply as it is shown, without the memory citation it ends with.
///
/// Codex closes an answer that drew on its memory with a block for its own app: `<oai-mem-citation>`, holding
/// `<citation_entries>` and `<rollout_ids>`. The record keeps the reply as it was written, so each place that shows one
/// drops the block here (the daemon does the same for the live conversation, `codex-citations.ts`).
public enum CodexCitation {
    private static let open = "<oai-mem-citation>"
    private static let close = "</oai-mem-citation>"

    /// `text` without a whole citation block that ends it. Only one whose tag starts a line goes, so a reply that writes
    /// about the tag keeps its words. `cut` is for a preview stopped partway: there a block that has begun and not
    /// ended goes too, down to a tag stopped mid-word, since its end is in the part not shown.
    public static func hidden(in text: String, cut: Bool = false) -> String {
        let shown = text.trimmingTrailingWhitespace
        if cut {
            // The preview stops inside the opening tag itself. From `<oai` on: a line that is only `<` or `<o` is as
            // likely the start of a list or a tag in a reply about a page.
            let line = shown[(shown.lastIndex(where: \.isNewline).map(shown.index(after:)) ?? shown.startIndex)...]
            if line.count >= 4, line.count < open.count, open.hasPrefix(line) {
                return String(shown[..<line.startIndex]).trimmingTrailingWhitespace
            }
        } else if !shown.hasSuffix(close) {
            // Read for every row a body draws: nothing more to look at in a text that doesn't end as a block does.
            return text
        }
        guard let start = shown.range(of: open, options: .backwards) else { return text }
        let before = shown[..<start.lowerBound]
        guard before.isEmpty || before.last?.isNewline == true else { return text }
        let rest = shown[start.upperBound...]
        if let end = rest.range(of: close) {
            guard end.upperBound == rest.endIndex else { return text }
        } else if !cut {
            return text
        }
        return String(before).trimmingTrailingWhitespace
    }
}

private extension String {
    var trimmingTrailingWhitespace: String {
        var copy = self[...]
        while let last = copy.last, last.isWhitespace { copy = copy.dropLast() }
        return String(copy)
    }
}
