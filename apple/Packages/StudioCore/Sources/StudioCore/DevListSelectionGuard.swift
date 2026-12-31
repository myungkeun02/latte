import Foundation

/// Guards Dev list selection and navigation state against synthetic/non-session row identifiers
/// (such as owner-ask cards, attention items, orchestration cards, fanout cards, or virtual triggers).
public enum DevListSelectionGuard {
    /// Synthetic non-session identifier prefixes that must never enter session selection state.
    public static let syntheticPrefixes: [String] = [
        "single:",
        "batch:",
        "attn:",
        "orch:",
        "fanout:",
        "trigger:",
    ]

    /// Returns `true` when `rawId` is `nil`, empty/whitespace-only, or carries a known synthetic non-session prefix.
    public static func isSyntheticOrInvalid(_ rawId: String?) -> Bool {
        validSessionId(rawId) == nil
    }

    /// Returns a trimmed valid session ID, or `nil` if `rawId` is empty/whitespace or synthetic.
    public static func validSessionId(_ rawId: String?) -> String? {
        guard let trimmed = rawId?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
            return nil
        }
        let lower = trimmed.lowercased()
        guard !syntheticPrefixes.contains(where: { lower.hasPrefix($0) }) else {
            return nil
        }
        return trimmed
    }

    /// Sanitizes an incoming selection update for a Dev list `selection:` binding.
    /// - Explicit `nil` clears selection.
    /// - A valid session ID becomes the new selection.
    /// - A synthetic or empty/whitespace candidate is rejected, preserving `current` if valid.
    public static func sanitizeSelectionUpdate(candidate: String?, current: String?) -> String? {
        guard let candidate else { return nil }
        if let valid = validSessionId(candidate) {
            return valid
        }
        return validSessionId(current)
    }

    /// Resolves the first valid session ID from prioritized candidates (`sessionId`, `parentSessionId`, `fallback`).
    public static func resolveSessionId(
        sessionId: String?,
        parentSessionId: String? = nil,
        fallback: String? = nil
    ) -> String? {
        if let primary = validSessionId(sessionId) { return primary }
        if let parent = validSessionId(parentSessionId) { return parent }
        if let fb = validSessionId(fallback) { return fb }
        return nil
    }

    /// Resolves the best valid target session ID for an owner ask, falling back to `parentSessionId` and `fallback`.
    public static func resolveSessionId(for ask: DevOwnerAsk, fallback: String? = nil) -> String? {
        resolveSessionId(sessionId: ask.sessionId, parentSessionId: ask.parentSessionId, fallback: fallback)
    }
}
