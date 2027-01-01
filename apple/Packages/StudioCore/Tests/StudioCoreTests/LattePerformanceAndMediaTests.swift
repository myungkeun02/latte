import CoreGraphics
import ImageIO
import Observation
import Synchronization
import UniformTypeIdentifiers
import XCTest
@testable import StudioCore

/// P1 large-session performance tests: per-session observation isolation & O(1) metadata updates.
@MainActor
final class LatteLargeSessionPerformanceTests: XCTestCase {
    private func observed(_ read: () -> Void, during change: () -> Void) -> Bool {
        let fired = Mutex(false)
        withObservationTracking(read) { fired.withLock { $0 = true } }
        change()
        return fired.withLock { $0 }
    }

    private func ask(_ id: String, session: String, state: String = "pending") throws -> DevOwnerAsk {
        try AXJSON.decoder.decode(
            DevOwnerAsk.self,
            from: Data(#"{"id":"\#(id)","question":"q","sessionId":"\#(session)","state":"\#(state)"}"#.utf8)
        )
    }

    private func makeSession(_ id: String, parentId: String? = nil, status: String = "running") -> DevSession {
        var row = try! AXJSON.decoder.decode(DevSession.self, from: Data(#"{"id":"\#(id)","status":"\#(status)"}"#.utf8))
        row.parentId = parentId
        return row
    }

    private func message(from sender: String) -> DevTurn {
        try! AXJSON.decoder.decode(
            DevTurn.self,
            from: Data(#"{"id":"message-\#(sender)","role":"message","text":"report","from":{"sessionId":"\#(sender)","title":"child"}}"#.utf8)
        )
    }

    private func fleet(turns: Int = 500) -> DevStore {
        let dev = DevStore(client: { nil }, cacheURL: nil)
        for i in 0..<16 {
            var row = makeSession("s\(i)", parentId: i == 1 ? "s0" : nil)
            dev.upsert(row)
            row.turns = (0..<turns).map { DevTurn(id: "s\(i)-t\($0)", role: "assistant", text: "turn \($0)", status: "done") }
            if i == 0 {
                row.turns?.append(message(from: "s1"))
            }
            dev.details[row.id] = row
        }
        return dev
    }

    private func touchEverything(of id: String, in dev: DevStore) {
        dev.apply(.statusNote(sessionId: id, message: "testing", phase: nil, progress: nil), to: id)
        dev.apply(.queue(sessionId: id, queue: [DevQueuedMessage(id: "q", text: "later")]), to: id)
        dev.apply(.turn(DevTurn(id: "live", role: "assistant", text: "a", status: "running")), to: id)
        dev.apply(.delta(turnId: "live", text: "b"), to: id)
        dev.apply(.tool(turnId: "live", tool: DevTool(id: "tool", name: "Bash", summary: "", status: "running")), to: id)
        dev.apply(.permission(turnId: "live", permission: DevPermission(id: "p", tool: "Bash", title: "run")), to: id)
        var row = dev.sessionSummary(id)!
        row.title = "renamed \(id)"
        row.updatedAt = row.updatedAt.addingTimeInterval(60)
        dev.apply(.session(row), to: id)
        dev.apply(.status(sessionId: id, status: "idle"), to: id)
    }

    func testAnotherSessionsEventsNeverInvalidateSessionReaders() {
        let dev = fleet(turns: 3)
        let reads: [(String, () -> Void)] = [
            ("session", { _ = dev.session("s0") }),
            ("extraAsks", { _ = dev.extraAsks(for: "s0") }),
            ("usage", { _ = dev.usageForSession("s0") }),
        ]
        for (name, read) in reads {
            XCTAssertFalse(observed(read) { touchEverything(of: "s2", in: dev) }, name)
        }
        XCTAssertEqual(dev.session("s2")?.title, "renamed s2")
        XCTAssertEqual(dev.session("s2")?.turns?.last?.text, "ab")
    }

    func testEveryChangeStillInvalidatesItsOwnSession() throws {
        let dev = fleet(turns: 3)
        func changes(_ name: String, _ change: () -> Void, line: UInt = #line) {
            XCTAssertTrue(observed({ _ = dev.session("s0") }, during: change), name, line: line)
        }
        changes("note") { dev.apply(.statusNote(sessionId: "s0", message: "n", phase: nil, progress: nil), to: "s0") }
        changes("turn") { dev.apply(.turn(DevTurn(id: "live", role: "assistant", text: "a", status: "running")), to: "s0") }
        changes("delta") { dev.apply(.delta(turnId: "live", text: "b"), to: "s0") }
        changes("tool") { dev.apply(.tool(turnId: "live", tool: DevTool(id: "x", name: "Bash", summary: "", status: "running")), to: "s0") }
        changes("permission") { dev.apply(.permission(turnId: "live", permission: DevPermission(id: "p", tool: "t", title: "a")), to: "s0") }
        changes("mode") { dev.setApprovalModeLocally("s0", "plan") }
        let question = try ask("a", session: "s0")
        changes("ask") { dev.apply(.ownerAsk(turnId: "live", ask: question), to: "s0") }
        changes("status") { dev.apply(.status(sessionId: "s0", status: "idle"), to: "s0") }
        changes("direct write") { dev.details["s0"]?.title = "direct" }
        changes("removal") { dev.details["s0"] = nil }
        changes("return") { dev.details["s0"] = makeSession("s0") }
        changes("disconnect") { dev.disconnect() }
    }

    func testMetadataUpdatesScanZeroTurnsAcross16SessionsOf500() throws {
        let dev = fleet()
        let question = try ask("a", session: "s3")
        dev.apply(.ownerAsk(turnId: "s3-t10", ask: question), to: "s3")
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["a"])
        dev.apply(.turn(DevTurn(id: "live", role: "assistant", text: "", status: "running")), to: "s3")

        let scanned = dev.askScannedTurns
        for i in 0..<16 {
            dev.apply(.statusNote(sessionId: "s\(i)", message: "testing", phase: nil, progress: 10), to: "s\(i)")
        }
        dev.apply(.permission(turnId: "live", permission: DevPermission(id: "p", tool: "t", title: "a")), to: "s3")
        dev.apply(.queue(sessionId: "s3", queue: [DevQueuedMessage(id: "q", text: "later")]), to: "s3")
        dev.apply(.delta(turnId: "live", text: "b"), to: "s3")
        for i in 0..<16 {
            var row = try XCTUnwrap(dev.sessionSummary("s\(i)"))
            row.title = "renamed"
            row.statusNote = "merged"
            row.updatedAt = row.updatedAt.addingTimeInterval(60)
            dev.mergeSummary(row, full: false)
        }
        XCTAssertEqual(dev.askScannedTurns, scanned, "Metadata updates must scan zero turns")
        XCTAssertEqual(dev.details["s3"]?.statusNote, "merged")
        XCTAssertEqual(dev.details["s3"]?.turns?.count, 501)
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["a"])
    }

    func testAnAskRescansOnlyItsOwnSessionAndSummaryAskScansZeroTurns() throws {
        let dev = fleet()
        let scannedBeforeAsk = dev.askScannedTurns
        let question = try ask("a", session: "s3")
        dev.apply(.ownerAsk(turnId: "s3-t10", ask: question), to: "s3")
        XCTAssertLessThanOrEqual(dev.askScannedTurns - scannedBeforeAsk, 500)
        XCTAssertGreaterThan(dev.askScannedTurns, scannedBeforeAsk)
        XCTAssertEqual(dev.effectiveOpenAsks.map(\.id), ["a"])

        let scannedBeforeSummary = dev.askScannedTurns
        var row = try XCTUnwrap(dev.sessionSummary("s4"))
        row.ownerAsks = [try ask("b", session: "s4")]
        row.updatedAt = row.updatedAt.addingTimeInterval(60)
        dev.mergeSummary(row, full: false)
        XCTAssertEqual(Set(dev.effectiveOpenAsks.map(\.id)), Set(["a", "b"]))
        XCTAssertEqual(dev.askScannedTurns, scannedBeforeSummary)
    }

    func testChildSendersObserveOnlySendersParents() throws {
        let dev = fleet(turns: 3)
        let turns = try XCTUnwrap(dev.details["s0"]?.turns)
        let read = { _ = dev.childSenders(of: "s0", in: turns[...]) }
        XCTAssertEqual(dev.childSenders(of: "s0", in: turns[...]), ["s1"])
        XCTAssertFalse(observed(read) { touchEverything(of: "s2", in: dev); touchEverything(of: "s1", in: dev) })

        var moved = try XCTUnwrap(dev.sessionSummary("s1"))
        moved.parentId = "s5"
        XCTAssertTrue(observed(read) { dev.upsert(moved) })
        XCTAssertEqual(dev.childSenders(of: "s0", in: turns[...]), [])
    }
}

final class LatteTranscriptWindowTests: XCTestCase {
    private func turns(_ n: Int) -> [DevTurn] {
        (0..<n).map { DevTurn(id: "t\($0)", role: "assistant", text: "") }
    }

    func testRewindowsOver120TurnsBackToLast60WhenAtBottomAndIdle() {
        let atLimit = turns(120), over = turns(121), long = turns(500)
        var window = DevTranscriptWindow()
        window.pin(to: long[0].id)
        XCTAssertFalse(window.rewindow(atLimit, nearBottom: true, scrollBusy: false))
        XCTAssertTrue(window.canRewindow(over, nearBottom: true, scrollBusy: false))
        XCTAssertTrue(window.rewindow(long, nearBottom: true, scrollBusy: false))
        XCTAssertEqual(window.start(in: long), 440)
        XCTAssertFalse(window.rewindow(long, nearBottom: true, scrollBusy: false))
    }

    func testPrependGenerationPreventsStaleResetAndBlocksRewindow() {
        let long = turns(500)
        var window = DevTranscriptWindow()
        let first = window.beginPrepend(from: "t300")
        let second = window.beginPrepend(from: "t240")
        XCTAssertFalse(window.rewindow(long, nearBottom: true, scrollBusy: false))
        window.endPrepend(first)
        XCTAssertTrue(window.prepending)
        window.endPrepend(second)
        XCTAssertFalse(window.prepending)
        XCTAssertTrue(window.rewindow(long, nearBottom: true, scrollBusy: false))

        let old = window.beginPrepend(from: "t1")
        window.cancelPrepend()
        XCTAssertFalse(window.prepending)
        _ = window.beginPrepend(from: "t2")
        window.endPrepend(old)
        XCTAssertTrue(window.prepending)
    }

    func testVisibleEntriesPreserveStableTurnIdentityAcrossPrepends() {
        let base = turns(100)
        var window = DevTranscriptWindow()
        let before = window.visibleEntries(in: base)
        XCTAssertEqual(before.count, 60)
        XCTAssertEqual(before.first?.id, "t40")
        XCTAssertEqual(before.first?.index, 40)

        // Prepend 40 earlier turns (e.g. server `loadEarlier`) and reveal from the beginning.
        let earlier = (0..<40).map { DevTurn(id: "earlier-\($0)", role: "assistant", text: "") }
        let expanded = earlier + base
        _ = window.beginPrepend(from: expanded.first?.id)
        let after = window.visibleEntries(in: expanded)
        XCTAssertEqual(after.count, 140)

        // Previously visible turns shifted array indices (+40), but every entry's `id` stayed equal to `turn.id`.
        let shiftedSlice = Array(after.suffix(60))
        XCTAssertEqual(shiftedSlice.map(\.id), before.map(\.id), "Stable turn IDs must survive prepending earlier turns")
        XCTAssertEqual(shiftedSlice.first?.index, 80)
        XCTAssertEqual(shiftedSlice.first?.id, "t40")
    }
}

final class LatteFileCacheSeedCapTests: XCTestCase {
    private func makeCache(_ policy: FileCachePolicy = .default, now: @escaping @Sendable () -> Date = { .now }) -> FileCache {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent("latte-seed-\(UUID().uuidString)", isDirectory: true)
        addTeardownBlock { try? FileManager.default.removeItem(at: root) }
        return FileCache(rootURL: root, policy: policy, now: now)
    }

    func testSeedsStayWithin32MBBudgetDroppingOldestLRUFirst() async {
        let frozen = Date(timeIntervalSinceReferenceDate: 800_000_000)
        let cache = makeCache(now: { frozen })
        let tenMB = Data(count: 10 * 1_048_576)
        for i in 0..<5 { await cache.seed(tenMB, for: "k\(i)") }
        var held: [String] = []
        for i in 0..<5 where await cache.seededData(forKey: "k\(i)") != nil { held.append("k\(i)") }
        XCTAssertEqual(held, ["k2", "k3", "k4"])
    }

    func testReadingRefreshesLRUAndResetForServerSwitchPrunesCleanly() async {
        let cache = makeCache(FileCachePolicy(maxSeedBytes: 30))
        for key in ["a", "b", "c"] { await cache.seed(Data(count: 10), for: key) }
        _ = await cache.seededData(forKey: "a")
        await cache.seed(Data(count: 10), for: "c")
        await cache.seed(Data(count: 10), for: "d")
        var held: [String] = []
        for key in ["a", "b", "c", "d"] where await cache.seededData(forKey: key) != nil { held.append(key) }
        XCTAssertEqual(held, ["a", "c", "d"])

        // Oversized seed is rejected and evicts nothing.
        await cache.seed(Data(count: 31), for: "too-big")
        let tooBig = await cache.seededData(forKey: "too-big")
        let stillA = await cache.seededData(forKey: "a")
        XCTAssertNil(tooBig)
        XCTAssertNotNil(stillA)

        // resetForServerSwitch cleanly clears all seeds and seed tracking.
        await cache.resetForServerSwitch()
        let afterReset = await cache.seededData(forKey: "a")
        XCTAssertNil(afterReset)
        // Re-seeding after reset works without infinite loop or stale byte counts.
        await cache.seed(Data(count: 25), for: "fresh")
        let fresh = await cache.seededData(forKey: "fresh")
        XCTAssertEqual(fresh?.count, 25)
    }

    func testResolveConsumesDevPrefixedSeedWithoutNetwork() async throws {
        let cache = makeCache()
        let client = APIClient(config: ServerConfig(baseURL: URL(string: "https://seed.example.test")!, token: "t", deviceId: "d", deviceName: "n"))
        let payload = Data("uploaded-image-bytes".utf8)
        let devImage = DevImageRef(id: "img42", url: "dev/attach/img42", name: "shot.png", contentType: "image/png", size: payload.count, kind: "image")
        let desc = FileDescriptor.from(devImage: devImage)
        XCTAssertEqual(desc.id, "dev-img42")

        await cache.seed(payload, for: desc, client: client)
        let resolved = try await cache.resolve(desc, client: client)
        XCTAssertEqual(try Data(contentsOf: resolved), payload)
        let remaining = await cache.seededData(forKey: FileCache.scopedKey(for: desc, client: client))
        XCTAssertNil(remaining, "Seed must be dropped from RAM once stored to disk")
    }
}

final class LatteOutgoingImageTests: XCTestCase {
    private let gps: [CFString: Any] = [
        kCGImagePropertyGPSDictionary: [
            kCGImagePropertyGPSLatitude: 37.5, kCGImagePropertyGPSLatitudeRef: "N",
            kCGImagePropertyGPSLongitude: 127.0, kCGImagePropertyGPSLongitudeRef: "E",
        ] as [CFString: Any],
    ]

    private func makeImage(_ side: Int, noise: Bool = false) -> CGImage {
        var bytes = [UInt8](repeating: 128, count: side * side * 4)
        if noise { arc4random_buf(&bytes, bytes.count) }
        return CGImage(
            width: side, height: side, bitsPerComponent: 8, bitsPerPixel: 32, bytesPerRow: side * 4,
            space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.noneSkipLast.rawValue),
            provider: CGDataProvider(data: Data(bytes) as CFData)!,
            decode: nil, shouldInterpolate: false, intent: .defaultIntent
        )!
    }

    private func encode(_ image: CGImage, as type: UTType, _ properties: [CFString: Any] = [:]) throws -> Data {
        let out = NSMutableData()
        let dest = try XCTUnwrap(CGImageDestinationCreateWithData(out, type.identifier as CFString, 1, nil))
        CGImageDestinationAddImage(dest, image, properties as CFDictionary)
        XCTAssertTrue(CGImageDestinationFinalize(dest))
        return out as Data
    }

    private func pixelWidth(_ data: Data) throws -> Int {
        let src = try XCTUnwrap(CGImageSourceCreateWithData(data as CFData, nil))
        return try XCTUnwrap(CGImageSourceCreateImageAtIndex(src, 0, nil)).width
    }

    func testGPSIsStrippedFromJPEGAndPNGAndHEICWhileCleanImagesPassUnchanged() throws {
        for (type, format) in [(UTType.jpeg, OutgoingImage.Format.jpeg), (.png, .png)] {
            let original = try encode(makeImage(64), as: type, gps)
            XCTAssertTrue(OutgoingImage.hasLocation(original), type.identifier)
            let sent = try XCTUnwrap(OutgoingImage.prepare(original))
            XCTAssertFalse(OutgoingImage.hasLocation(sent.data), type.identifier)
            XCTAssertNil(sent.data.range(of: Data("GPSLatitude".utf8)), type.identifier)
            XCTAssertEqual(sent.format, format)
            XCTAssertEqual(try pixelWidth(sent.data), 64)
        }

        let heic = try encode(makeImage(64), as: .heic, gps)
        let heicSent = try XCTUnwrap(OutgoingImage.prepare(heic))
        XCTAssertEqual(heicSent.format, .jpeg)
        XCTAssertFalse(OutgoingImage.hasLocation(heicSent.data))

        for type in [UTType.png, .jpeg, .gif] {
            let clean = try encode(makeImage(32), as: type)
            XCTAssertEqual(OutgoingImage.prepare(clean)?.data, clean, type.identifier)
        }
    }

    func testRotatedPNGWithGPSStaysUprightAndWebPStripsMetadataChunks() throws {
        let wide = try XCTUnwrap(makeImage(64).cropping(to: CGRect(x: 0, y: 0, width: 64, height: 32)))
        let rotated = try encode(wide, as: .png, gps.merging([kCGImagePropertyOrientation: 6]) { $1 })
        let sent = try XCTUnwrap(OutgoingImage.prepare(rotated))
        XCTAssertFalse(OutgoingImage.hasLocation(sent.data))
        XCTAssertEqual(try pixelWidth(sent.data), 32)

        func chunk(_ name: String, _ body: [UInt8]) -> [UInt8] {
            let n = UInt32(body.count)
            return Array(name.utf8) + [UInt8(n & 255), UInt8(n >> 8 & 255), UInt8(n >> 16 & 255), UInt8(n >> 24)] + body + (body.count % 2 == 1 ? [0] : [])
        }
        func webp(_ chunks: [UInt8]) -> Data {
            let n = UInt32(chunks.count + 4)
            return Data(Array("RIFF".utf8) + [UInt8(n & 255), UInt8(n >> 8 & 255), UInt8(n >> 16 & 255), UInt8(n >> 24)] + Array("WEBP".utf8) + chunks)
        }
        let pixels = chunk("VP8 ", [1, 2, 3])
        let original = webp(chunk("VP8X", [0x1C] + [UInt8](repeating: 0, count: 9)) + pixels + chunk("EXIF", [9, 9, 9]) + chunk("XMP ", [8, 8]))
        let expected = webp(chunk("VP8X", [0x10] + [UInt8](repeating: 0, count: 9)) + pixels)
        XCTAssertEqual(OutgoingImage.removingWebPMetadata(original), expected)
        XCTAssertNil(OutgoingImage.removingWebPMetadata(original.dropLast(4)))
    }

    func test12MBLimitAndUndecodableLocationCheck() throws {
        let big = try encode(makeImage(2200, noise: true), as: .png)
        XCTAssertGreaterThan(big.count, OutgoingImage.maxUploadBytes)
        let sent = try XCTUnwrap(OutgoingImage.prepare(big))
        XCTAssertEqual(sent.format, .jpeg)
        XCTAssertLessThanOrEqual(sent.data.count, OutgoingImage.maxUploadBytes)

        XCTAssertNil(OutgoingImage.prepare(Data("GIF89a".utf8) + Data(count: OutgoingImage.maxUploadBytes)))
        XCTAssertNil(OutgoingImage.prepare(Data()))
        XCTAssertNil(OutgoingImage.prepare(Data(count: OutgoingImage.maxInputBytes + 1)))

        XCTAssertTrue(OutgoingImage.maySendUnchanged(Data("<svg/>".utf8)))
        XCTAssertFalse(OutgoingImage.maySendUnchanged(try encode(makeImage(32), as: .heic, gps)))
        XCTAssertFalse(OutgoingImage.maySendUnchanged(Data(count: OutgoingImage.maxUploadBytes + 1)))
    }
}
