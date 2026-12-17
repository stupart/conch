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
    /// ended goes too, since its end is in the part not shown.
    public static func hidden(in text: String, cut: Bool = false) -> String {
        guard let start = text.range(of: open, options: .backwards) else { return text }
        let before = text[..<start.lowerBound]
        guard before.isEmpty || before.last == "\n" || before.last == "\r\n" else { return text }
        let rest = text[start.upperBound...]
        if let end = rest.range(of: close) {
            guard rest[end.upperBound...].allSatisfy(\.isWhitespace) else { return text }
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
