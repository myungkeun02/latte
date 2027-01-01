import Foundation

/// A single rendered turn paired with its stable turn identity (`turn.id`) and current index in the full array.
public struct DevTranscriptWindowEntry: Identifiable, Equatable, Sendable {
    public let index: Int
    public let turn: DevTurn
    public var id: String { turn.id }

    public init(index: Int, turn: DevTurn) {
        self.index = index
        self.turn = turn
    }
}

/// Tracks which turns of a long session the transcript stack renders: the tail, plus any turns revealed upward.
public struct DevTranscriptWindow: Equatable, Sendable {
    /// Turns rendered by default, and per upward reveal.
    public static let size = 60
    /// Once back at the bottom with more than this rendered, the window shrinks to the last `size` turns.
    public static let limit = size * 2

    /// First rendered turn. `nil` means the last `size` turns.
    public private(set) var startId: String?
    /// Older rows are being prepended: the list anchors to the bottom so visible rows stay still meanwhile.
    public private(set) var prepending = false
    private var generation = 0

    public init() {}

    /// Index of the first rendered turn. Short sessions always render every turn regardless of pin.
    public func start(in turns: [DevTurn]) -> Int {
        if turns.count <= Self.size { return 0 }
        if let startId, let i = turns.firstIndex(where: { $0.id == startId }) { return i }
        return turns.count - Self.size
    }

    /// Returns the visible turns keyed by stable `turn.id` so prepending earlier turns preserves SwiftUI row `@State`.
    public func visibleEntries(in turns: [DevTurn]) -> [DevTranscriptWindowEntry] {
        let first = start(in: turns)
        return turns[first...].indices.map { DevTranscriptWindowEntry(index: $0, turn: turns[$0]) }
    }

    public mutating func pin(to id: String?) {
        if startId != id { startId = id }
    }

    /// Starts showing older turns from `id`. Pass the returned token to `endPrepend` once rows settle.
    public mutating func beginPrepend(from id: String?) -> Int {
        pin(to: id)
        prepending = true
        generation &+= 1
        return generation
    }

    /// Ignored when a newer prepend (or a session switch) took over since `token`.
    public mutating func endPrepend(_ token: Int) {
        if token == generation, prepending { prepending = false }
    }

    public mutating func cancelPrepend() {
        generation &+= 1
        if prepending { prepending = false }
    }

    /// True when rows above can be dropped without jumping: resting at the bottom, idle, and not prepending.
    public func canRewindow(_ turns: [DevTurn], nearBottom: Bool, scrollBusy: Bool) -> Bool {
        nearBottom && !scrollBusy && !prepending && turns.count > Self.limit && turns.count - start(in: turns) > Self.limit
    }

    /// Shrinks back to the last `size` turns when `canRewindow`; returns `true` when it did.
    @discardableResult
    public mutating func rewindow(_ turns: [DevTurn], nearBottom: Bool, scrollBusy: Bool) -> Bool {
        guard canRewindow(turns, nearBottom: nearBottom, scrollBusy: scrollBusy) else { return false }
        startId = turns[turns.count - Self.size].id
        return true
    }
}
