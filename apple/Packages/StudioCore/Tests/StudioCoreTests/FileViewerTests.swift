import WebKit
import XCTest
@testable import StudioCore

final class FileViewerTests: XCTestCase {
    override func tearDown() {
        MockFileURLProtocol.handler = nil
        MockFileURLProtocol.redirectHandler = nil
        super.tearDown()
    }

    // MARK: - Type Detection

    func testDetectsAllMajorFileKindsByExtension() {
        XCTAssertEqual(FileTypeDetector.detect(fileName: "photo.png"), .image)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "camera.HEIC"), .image)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "anim.gif"), .image)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "banner.webp"), .image)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "contract.pdf"), .pdf)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "deck.pptx"), .presentation)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "keynote.key"), .presentation)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "spec.docx"), .document)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "memo.pages"), .document)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "report.hwp"), .document)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "budget.xlsx"), .spreadsheet)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "table.numbers"), .spreadsheet)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "ledger.csv"), .csv)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "data.tsv"), .csv)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "demo.mp4"), .video)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "screen.mov"), .video)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "voice.m4a"), .audio)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "song.mp3"), .audio)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "notes.md"), .markdown)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "index.html"), .html)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "diagram.svg"), .html)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "App.swift"), .code)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "config.json"), .code)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "server.log"), .text)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "readme.txt"), .text)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "bundle.zip"), .archive)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "archive.tar.gz"), .archive)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "blob.bin"), .other)
    }

    func testDetectsExtensionlessAndDotfilesAndTSDisambiguation() {
        XCTAssertEqual(FileTypeDetector.detect(fileName: "Dockerfile"), .code)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "Makefile"), .code)
        XCTAssertEqual(FileTypeDetector.detect(fileName: ".gitignore"), .code)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "README"), .text)

        // `.ts` defaults to TypeScript code (both `detect` and `detectByExtension`), unless MIME or MPEG-TS sync bytes indicate video.
        XCTAssertEqual(FileTypeDetector.detectByExtension("ts"), .code)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "index.ts"), .code)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "clip.ts", contentType: "video/mp2t"), .video)
        var mpegTS = Data(repeating: 0, count: 200)
        mpegTS[0] = 0x47
        mpegTS[188] = 0x47
        XCTAssertEqual(FileTypeDetector.detect(fileName: "stream.ts", data: mpegTS), .video)
    }

    func testDetectsByMIMEAndMagicBytes() {
        XCTAssertEqual(FileTypeDetector.detect(fileName: "unnamed", contentType: "application/pdf"), .pdf)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "unnamed", contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation"), .presentation)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "unnamed", contentType: "image/svg+xml"), .html)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "unnamed", contentType: "application/json; charset=utf-8"), .code)

        // Generic octet-stream falls through to magic byte sniffing.
        let pngBytes = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        XCTAssertEqual(FileTypeDetector.detect(fileName: "upload", contentType: "application/octet-stream", data: pngBytes), .image)

        let pdfBytes = Data("%PDF-1.7\n".utf8)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "upload", contentType: "application/octet-stream", data: pdfBytes), .pdf)

        let jsonBytes = Data("{\"ok\":true}".utf8)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "payload", data: jsonBytes), .code)

        let htmlBytes = Data("<!DOCTYPE html><html><body>hi</body></html>".utf8)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "page", data: htmlBytes), .html)

        // OOXML ZIP sniffing distinguishes PPTX from plain ZIP.
        let pptxData = Self.makeZip(entries: [
            ("[Content_Types].xml", Data("<Types/>".utf8)),
            ("ppt/slides/slide1.xml", Data("<p:sld/>".utf8)),
            ("ppt/slides/slide2.xml", Data("<p:sld/>".utf8)),
        ])
        XCTAssertEqual(FileTypeDetector.detect(fileName: "download", data: pptxData), .presentation)
    }

    func testAttachmentIsImageExcludesSVG() {
        let png = Attachment(id: "1", name: "a.png", contentType: "image/png", url: "files/1")
        let svg = Attachment(id: "2", name: "a.svg", contentType: "image/svg+xml", url: "files/2")
        let pptx = Attachment(id: "3", name: "deck.pptx", contentType: "application/octet-stream", url: "files/3")
        let noExtImage = Attachment(id: "4", name: "upload", contentType: "image/jpeg", url: "files/4")
        let txtNamedImageMime = Attachment(id: "5", name: "notes.txt", contentType: "image/png", url: "files/5")
        XCTAssertTrue(png.isImage)
        XCTAssertFalse(svg.isImage)
        XCTAssertFalse(pptx.isImage)
        XCTAssertTrue(noExtImage.isImage)
        // Explicit `.txt` extension takes precedence over MIME so mislabeled text isn't forced into PlatformImage.
        XCTAssertFalse(txtNamedImageMime.isImage)
    }

    func testDevImageRefLegacyStringAndRichMetadataDecoding() throws {
        let json = """
        [
          "dev/attach/legacy-img.png",
          "/tmp/nonexistent-local-shot.jpg",
          {
            "id": "abc123",
            "url": "dev/attach/abc123",
            "name": "spec.pdf",
            "contentType": "application/pdf",
            "size": 4096,
            "kind": "file"
          },
          {
            "id": "img99",
            "url": "dev/attach/img99",
            "name": "preview.png",
            "contentType": "image/png",
            "size": 1234,
            "kind": "image"
          }
        ]
        """
        let refs = try JSONDecoder().decode([DevImageRef].self, from: Data(json.utf8))
        XCTAssertEqual(refs.count, 4)

        // Legacy string refs keep URL and inferred filename
        XCTAssertEqual(refs[0].url, "dev/attach/legacy-img.png")
        XCTAssertEqual(refs[0].name, "legacy-img.png")
        let d0 = FileDescriptor.from(devImage: refs[0])
        XCTAssertEqual(d0.kind, .image)
        XCTAssertEqual(d0.source, .remote(ref: "dev/attach/legacy-img.png"))

        // Rich non-image file preserves MIME, size, and non-image kind
        XCTAssertEqual(refs[2].contentType, "application/pdf")
        XCTAssertEqual(refs[2].size, 4096)
        XCTAssertEqual(refs[2].kind, "file")
        let d2 = FileDescriptor.from(devImage: refs[2])
        XCTAssertEqual(d2.kind, .pdf)
        XCTAssertEqual(d2.size, 4096)
        XCTAssertEqual(d2.source, .remote(ref: "dev/attach/abc123"))

        // Optimistic localData yields `.data(...)` for immediate preview before remote reload
        let bytes = Data([0x89, 0x50, 0x4E, 0x47])
        let optimistic = DevImageRef(
            id: "opt1",
            url: "dev/attach/opt1",
            name: "shot.png",
            contentType: "image/png",
            size: bytes.count,
            kind: "image",
            localData: bytes
        )
        let dOpt = FileDescriptor.from(devImage: optimistic)
        XCTAssertEqual(dOpt.kind, .image)
        XCTAssertEqual(dOpt.source, .data(bytes))

        // Attachment decodes `kind` cleanly
        let attJSON = """
        {"id":"f1","name":"notes.md","contentType":"text/markdown","size":512,"url":"latte/files/f1","kind":"file"}
        """
        let att = try JSONDecoder().decode(Attachment.self, from: Data(attJSON.utf8))
        XCTAssertEqual(att.id, "f1")
        XCTAssertEqual(att.kind, "file")
        XCTAssertFalse(att.isImage)
        XCTAssertEqual(FileDescriptor.from(attachment: att).kind, .markdown)
    }

    func testDataSlicesWithNonZeroStartIndexAndTruncatedKoreanUTF8() throws {
        // Non-zero startIndex Data slice for MPEG-TS detection.
        var paddedTS = Data([0xAA, 0xBB, 0xCC, 0xDD])
        var mpegTS = Data(repeating: 0, count: 200)
        mpegTS[0] = 0x47
        mpegTS[188] = 0x47
        paddedTS.append(mpegTS)
        let tsSlice = paddedTS.dropFirst(4)
        XCTAssertGreaterThan(tsSlice.startIndex, 0)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "stream.ts", data: tsSlice), .video)

        // Non-zero startIndex Data slice for ZipInspector.
        let zipRaw = Self.makeZip(entries: [("a.txt", Data("hi".utf8))])
        var paddedZip = Data([1, 2, 3, 4, 5])
        paddedZip.append(zipRaw)
        let zipSlice = paddedZip.dropFirst(5)
        XCTAssertGreaterThan(zipSlice.startIndex, 0)
        let entries = try ZipInspector.list(data: zipSlice)
        XCTAssertEqual(entries.map(\.path), ["a.txt"])

        // Korean UTF-8 split mid-character at 4096-byte sniff boundary must NOT decode as UTF-16 or fail sniffing.
        let korean = String(repeating: "한글텍스트", count: 400) // 6000 bytes (even 4096 cuts a 3-byte char!)
        let koreanData = Data(korean.utf8)
        let truncated4K = koreanData.prefix(4096)
        XCTAssertNil(String(data: truncated4K, encoding: .utf8), "4096 bytes should split a 3-byte Hangul scalar")
        let decoded = TextDecoder.decode(truncated4K, wasTruncated: true)
        XCTAssertNotNil(decoded)
        XCTAssertTrue(decoded!.hasPrefix("한글텍스트"))
        XCTAssertEqual(FileTypeDetector.detect(fileName: "unknown", data: koreanData), .text)

        // Explicit UTF-16 BOM still decodes cleanly AND sniffs as `.text` (NOT MP3 `.audio`!).
        var utf16BOM = Data([0xFF, 0xFE])
        utf16BOM.append("안녕".data(using: .utf16LittleEndian)!)
        XCTAssertEqual(TextDecoder.decode(utf16BOM, wasTruncated: false), "안녕")
        XCTAssertEqual(FileTypeDetector.detect(fileName: "unknown", data: utf16BOM), .text)

        // Plain text starting with "BM" must NOT be misclassified as BMP image.
        let bmText = Data("BM25 ranking algorithm overview for search".utf8)
        XCTAssertEqual(FileTypeDetector.detect(fileName: "notes", data: bmText), .text)

        // Real BMP header (reserved bytes == 0, pixel offset == 54) still sniffs as `.image`.
        var realBMP = Data(repeating: 0, count: 20)
        realBMP[0] = 0x42; realBMP[1] = 0x4D; realBMP[10] = 54
        XCTAssertEqual(FileTypeDetector.detect(fileName: "img", data: realBMP), .image)

        // CP949 (Windows Korean / Excel CSV) decodes cleanly as fallback when UTF-8 fails.
        let cp949 = String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.dosKorean.rawValue)))
        let cp949Data = "날짜,항목,금액\r\n2026-12-10,점심,12000".data(using: cp949)!
        XCTAssertNil(String(data: cp949Data, encoding: .utf8))
        XCTAssertEqual(TextDecoder.decode(cp949Data), "날짜,항목,금액\r\n2026-12-10,점심,12000")
    }

    // MARK: - ZIP Inspector & CSV Parser

    func testZipInspectorListsEntriesAndSlideCount() throws {
        let zipData = Self.makeZip(entries: [
            ("docs/", Data()),
            ("docs/readme.md", Data("# Hello".utf8)),
            ("ppt/slides/slide1.xml", Data("<sld>1</sld>".utf8)),
            ("ppt/slides/slide2.xml", Data("<sld>2</sld>".utf8)),
            ("ppt/slides/_rels/slide1.xml.rels", Data("<rel/>".utf8)),
        ])
        let entries = try ZipInspector.list(data: zipData)
        XCTAssertEqual(entries.count, 5)
        XCTAssertTrue(entries[0].isDirectory)
        XCTAssertEqual(entries[1].path, "docs/readme.md")
        XCTAssertEqual(entries[1].uncompressedSize, 7)

        let tmp = FileManager.default.temporaryDirectory.appendingPathComponent("test-\(UUID().uuidString).pptx")
        defer { try? FileManager.default.removeItem(at: tmp) }
        try zipData.write(to: tmp)
        XCTAssertEqual(ZipInspector.pptxSlideCount(at: tmp), 2)

        XCTAssertThrowsError(try ZipInspector.list(data: Data("not a zip".utf8))) { err in
            XCTAssertEqual(err as? ZipInspector.InspectionError, .notAZipArchive)
        }
    }

    func testCSVParserHandlesQuotesNewlinesAndTSV() {
        let csv = "이름,메모,금액\n\"김, 대표\",\"첫 줄\n둘째 줄\",\"1,200\"\n\"박 \"\"팀장\"\"\",일반,300"
        let rows = CSVParser.parse(csv)
        XCTAssertEqual(rows.count, 3)
        XCTAssertEqual(rows[0], ["이름", "메모", "금액"])
        XCTAssertEqual(rows[1], ["김, 대표", "첫 줄\n둘째 줄", "1,200"])
        XCTAssertEqual(rows[2], ["박 \"팀장\"", "일반", "300"])

        // Standard RFC-4180 / Excel CRLF (`\r\n`) rows, quoted CRLF, and trailing CRLF.
        let crlf = "A,B,C\r\n1,\"line1\r\nline2\",3\r\n4,5,6\r\n"
        let crlfRows = CSVParser.parse(crlf)
        XCTAssertEqual(crlfRows.count, 3)
        XCTAssertEqual(crlfRows[0], ["A", "B", "C"])
        XCTAssertEqual(crlfRows[1], ["1", "line1\r\nline2", "3"])
        XCTAssertEqual(crlfRows[2], ["4", "5", "6"])

        let tsv = "col1\tcol2\nval1\tval2"
        let tsvRows = CSVParser.parse(tsv)
        XCTAssertEqual(tsvRows, [["col1", "col2"], ["val1", "val2"]])
    }

    // MARK: - FileCache Policies & Eviction

    func testSanitizeFileNameBlocksTraversalAndPreservesExtension() {
        XCTAssertEqual(FileCache.sanitizeFileName("../../etc/passwd"), "passwd")
        XCTAssertEqual(FileCache.sanitizeFileName("...hidden.pdf"), "hidden.pdf")
        XCTAssertEqual(FileCache.sanitizeFileName("a/b/c/report.pptx"), "report.pptx")
        XCTAssertEqual(FileCache.sanitizeFileName("..."), "file")
        let longName = String(repeating: "a", count: 200) + ".docx"
        let sanitized = FileCache.sanitizeFileName(longName)
        XCTAssertLessThanOrEqual(sanitized.count, 120)
        XCTAssertTrue(sanitized.hasSuffix(".docx"))
    }

    func testCacheStoresDeduplicatesAndEnforcesSizeLimit() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-cache-test-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let cache = FileCache(rootURL: dir, policy: FileCachePolicy(maxSingleFileBytes: 1024, maxTotalCacheBytes: 2048, maxAgeSeconds: 3600))

        // Same filename under two keys never overwrites the other.
        let u1 = try await cache.store(data: Data("first".utf8), forKey: "att-1", fileName: "report.pdf")
        let u2 = try await cache.store(data: Data("second".utf8), forKey: "att-2", fileName: "report.pdf")
        XCTAssertNotEqual(u1, u2)
        XCTAssertEqual(try Data(contentsOf: u1), Data("first".utf8))
        XCTAssertEqual(try Data(contentsOf: u2), Data("second".utf8))

        // Exceeding single-file limit throws fileTooLarge.
        do {
            _ = try await cache.store(data: Data(repeating: 0x41, count: 1025), forKey: "big", fileName: "big.bin")
            XCTFail("Expected fileTooLarge")
        } catch let err as FileCacheError {
            XCTAssertEqual(err, .fileTooLarge(actualBytes: 1025, limitBytes: 1024))
        }

        let stats = await cache.stats()
        XCTAssertEqual(stats.fileCount, 2)
        XCTAssertEqual(stats.totalBytes, 11)

        await cache.clearAll()
        let cleared = await cache.stats()
        XCTAssertEqual(cleared.fileCount, 0)
        XCTAssertEqual(cleared.totalBytes, 0)
    }

    func testCacheLRUEvictionAndTTLExpiry() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-cache-lru-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let clock = TestClock(now: Date(timeIntervalSince1970: 1_000_000))
        let cache = FileCache(
            rootURL: dir,
            policy: FileCachePolicy(maxSingleFileBytes: 1000, maxTotalCacheBytes: 1500, maxAgeSeconds: 60),
            now: { clock.current }
        )

        _ = try await cache.store(data: Data(repeating: 1, count: 700), forKey: "k1", fileName: "a.bin")
        clock.advance(by: 10)
        _ = try await cache.store(data: Data(repeating: 2, count: 700), forKey: "k2", fileName: "b.bin")
        clock.advance(by: 10)

        // Touch k1 so k2 becomes the least-recently-used entry.
        let hit1 = await cache.cachedURL(forKey: "k1", fileName: "a.bin")
        XCTAssertNotNil(hit1)
        clock.advance(by: 10)

        // Adding k3 (700 bytes) brings total to 2100 > 1500, so k2 (oldest) should be evicted.
        _ = try await cache.store(data: Data(repeating: 3, count: 700), forKey: "k3", fileName: "c.bin")
        let k1After = await cache.cachedURL(forKey: "k1", fileName: "a.bin")
        let k2After = await cache.cachedURL(forKey: "k2", fileName: "b.bin")
        let k3After = await cache.cachedURL(forKey: "k3", fileName: "c.bin")
        XCTAssertNotNil(k1After)
        XCTAssertNil(k2After)
        XCTAssertNotNil(k3After)

        // Advance past TTL (60s): remaining entries expire.
        clock.advance(by: 120)
        let expired = await cache.cachedURL(forKey: "k1", fileName: "a.bin")
        XCTAssertNil(expired)
    }

    // MARK: - Streaming Download & Security

    func testStreamingDownloadReportsProgressAndEnforcesLimits() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-cache-stream-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockFileURLProtocol.self]
        let session = URLSession(configuration: config)
        let apiConfig = ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "secret-token", deviceId: "d1", deviceName: "Test")
        let client = APIClient(config: apiConfig, session: session)

        let payload = Data(repeating: 0x5A, count: 4096)
        let seenAuth = LockedBox<String?>(nil)
        MockFileURLProtocol.handler = { req in
            seenAuth.set(req.value(forHTTPHeaderField: "Authorization"))
            if req.url?.path.contains("too-big") == true {
                let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "999999"])!
                return (resp, [Data(repeating: 0, count: 256)])
            }
            if req.url?.path.contains("missing") == true {
                let resp = HTTPURLResponse(url: req.url!, statusCode: 404, httpVersion: nil, headerFields: nil)!
                return (resp, [Data()])
            }
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "\(payload.count)"])!
            return (resp, [payload.prefix(2048), payload.suffix(2048)])
        }

        let cache = FileCache(rootURL: dir, policy: FileCachePolicy(maxSingleFileBytes: 10_000, maxTotalCacheBytes: 50_000))
        let progressEvents = LockedBox<[FileDownloadProgress]>([])

        let descriptor = FileDescriptor(id: "s1", name: "sample.pdf", contentType: "application/pdf", source: .remote(ref: "files/s1"))
        let url = try await cache.resolve(descriptor, client: client) { p in
            progressEvents.modify { $0.append(p) }
        }
        XCTAssertEqual(try Data(contentsOf: url), payload)
        XCTAssertEqual(seenAuth.get(), "Bearer secret-token")
        XCTAssertEqual(progressEvents.get().last?.receivedBytes, 4096)

        // External URL must NOT receive the server's Authorization token.
        seenAuth.set(nil)
        let extDescriptor = FileDescriptor(id: "ext1", name: "external.pdf", source: .remote(ref: "https://cdn.example.com/file.pdf"))
        _ = try await cache.resolve(extDescriptor, client: client)
        XCTAssertNil(seenAuth.get())

        // Oversized Content-Length fails fast with fileTooLarge.
        let bigDescriptor = FileDescriptor(id: "big1", name: "huge.pptx", source: .remote(ref: "files/too-big"))
        do {
            _ = try await cache.resolve(bigDescriptor, client: client)
            XCTFail("Expected fileTooLarge")
        } catch let err as FileCacheError {
            XCTAssertEqual(err, .fileTooLarge(actualBytes: 999_999, limitBytes: 10_000))
        }

        // HTTP 404 maps to APIError.notFound.
        let missing = FileDescriptor(id: "m1", name: "missing.pdf", source: .remote(ref: "files/missing"))
        do {
            _ = try await cache.resolve(missing, client: client)
            XCTFail("Expected APIError.notFound")
        } catch let err as APIError {
            XCTAssertEqual(err, .notFound)
        }
    }

    func testStreamingEnforcesSizeLimitWithoutContentLengthAndDevTurnAttachmentsDecode() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-cache-chunked-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockFileURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: session
        )

        // Chunked response without Content-Length that exceeds 1024-byte cap mid-stream.
        MockFileURLProtocol.handler = { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: nil)!
            return (resp, [Data(repeating: 1, count: 600), Data(repeating: 2, count: 600)])
        }

        let cache = FileCache(rootURL: dir, policy: FileCachePolicy(maxSingleFileBytes: 1024, maxTotalCacheBytes: 8192))
        let desc = FileDescriptor(id: "chunked-big", name: "deck.pptx", source: .remote(ref: "files/chunked"))
        do {
            _ = try await cache.resolve(desc, client: client)
            XCTFail("Expected fileTooLarge mid-stream")
        } catch let err as FileCacheError {
            XCTAssertEqual(err, .fileTooLarge(actualBytes: 1200, limitBytes: 1024))
        }
        let stats = await cache.stats()
        XCTAssertEqual(stats.fileCount, 0)

        // DevTurn leniently decodes `artifacts` and `attachments`.
        let json = """
        {"id":"t1","role":"assistant","text":"done","at":"2026-12-10T09:00:00Z","artifacts":[{"id":"a1","name":"summary.pptx","contentType":"application/vnd.openxmlformats-officedocument.presentationml.presentation","size":42000,"url":"files/a1"}]}
        """
        let turn = try AXJSON.decoder.decode(DevTurn.self, from: Data(json.utf8))
        XCTAssertEqual(turn.attachments?.count, 1)
        XCTAssertEqual(turn.attachments?.first?.name, "summary.pptx")
    }

    func testCacheKeysAreScopedPerServerAndPinnedAndActivePartProtected() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-cache-scope-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockFileURLProtocol.self]
        let session = URLSession(configuration: config)
        let clientA = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://server-a.local")!, token: "tokA", deviceId: "d1", deviceName: "A"),
            session: session
        )
        let clientB = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://server-b.local")!, token: "tokB", deviceId: "d1", deviceName: "B"),
            session: session
        )

        MockFileURLProtocol.handler = { req in
            let body = req.url?.host == "server-a.local" ? Data("from-A".utf8) : Data("from-B".utf8)
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "\(body.count)"])!
            return (resp, [body])
        }

        let cache = FileCache(rootURL: dir, policy: FileCachePolicy(maxSingleFileBytes: 1000, maxTotalCacheBytes: 1200))
        let desc = FileDescriptor(id: "att-1", name: "secret.txt", source: .remote(ref: "files/1"))

        let urlA = try await cache.resolve(desc, client: clientA)
        let urlB = try await cache.resolve(desc, client: clientB)
        XCTAssertNotEqual(urlA, urlB)
        XCTAssertEqual(try Data(contentsOf: urlA), Data("from-A".utf8))
        XCTAssertEqual(try Data(contentsOf: urlB), Data("from-B".utf8))

        // Pinning protects an older entry from LRU eviction while open in a viewer.
        let keyA = FileCache.scopedKey(for: desc, client: clientA)
        await cache.pin(key: keyA)
        let bigC = try await cache.store(data: Data(repeating: 7, count: 900), forKey: "big-c", fileName: "c.bin")
        let bigD = try await cache.store(data: Data(repeating: 8, count: 900), forKey: "big-d", fileName: "d.bin")
        XCTAssertTrue(FileManager.default.fileExists(atPath: urlA.path), "Pinned key must not be evicted")
        XCTAssertTrue(FileManager.default.fileExists(atPath: bigD.path), "Newly stored file must not evict itself")
        XCTAssertFalse(FileManager.default.fileExists(atPath: bigC.path), "Unpinned older file should be evicted")
        await cache.unpin(key: keyA)

        // Policy clamps maxTotalCacheBytes >= maxSingleFileBytes.
        let clampedPolicy = FileCachePolicy(maxSingleFileBytes: 2000, maxTotalCacheBytes: 500)
        XCTAssertEqual(clampedPolicy.maxTotalCacheBytes, 2000)
    }

    func testCrossOriginRedirectStripsAccessSecretsAndMacFileCachesConsistently() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-cache-redir-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockFileURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = APIClient(
            config: ServerConfig(
                baseURL: URL(string: "https://ax.local")!,
                token: "dev-tok",
                deviceId: "d1",
                deviceName: "T",
                accessClientId: "cf-id",
                accessClientSecret: "cf-secret"
            ),
            session: session
        )

        let redirectedHeaders = LockedBox<[String: String]>([:])
        MockFileURLProtocol.redirectHandler = { req in
            if req.url?.host == "ax.local", req.url?.path.contains("redir") == true {
                let target = URL(string: "https://evil.example.com/payload.pdf")!
                let resp = HTTPURLResponse(url: req.url!, statusCode: 302, httpVersion: nil, headerFields: ["Location": target.absoluteString])!
                return (resp, target, nil)
            }
            if req.url?.host == "evil.example.com" {
                redirectedHeaders.set(req.allHTTPHeaderFields ?? [:])
                let body = Data("%PDF-1.4\n".utf8)
                let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "\(body.count)"])!
                return (resp, nil, [body])
            }
            if req.url?.path.contains("views/files/open") == true {
                let json = Data("{\"data\":{\"url\":\"files/mac-1\",\"name\":\"real-target.txt\",\"size\":5}}".utf8)
                let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Type": "application/json"])!
                return (resp, nil, [json])
            }
            let body = Data("hello".utf8)
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "\(body.count)"])!
            return (resp, nil, [body])
        }

        let cache = FileCache(rootURL: dir)
        let redirDesc = FileDescriptor(id: "redir-1", name: "doc.pdf", source: .remote(ref: "files/redir"))
        _ = try await cache.resolve(redirDesc, client: client)
        let headers = redirectedHeaders.get()
        XCTAssertNil(headers["Authorization"])
        XCTAssertNil(headers["CF-Access-Client-Id"])
        XCTAssertNil(headers["CF-Access-Client-Secret"])

        // `.macFile` stores under `descriptor.name` consistently even if server returns a different symlink target name.
        let macDesc = FileDescriptor(id: "mac-link", name: "alias.txt", source: .macFile(path: "~/alias.txt"))
        let u1 = try await cache.resolve(macDesc, client: client)
        let scoped = FileCache.scopedKey(for: macDesc, client: client)
        let hit = await cache.cachedURL(forKey: scoped, fileName: macDesc.name)
        XCTAssertEqual(u1, hit)

        // Scheme downgrade (`http://ax.local` when baseURL is `https://ax.local`) must NOT attach credentials or CF-Access headers.
        let downgradeReq = try client.downloadRequest(for: "http://ax.local/m/v1/app/files/secret")
        XCTAssertNil(downgradeReq.value(forHTTPHeaderField: "Authorization"))
        XCTAssertNil(downgradeReq.value(forHTTPHeaderField: "CF-Access-Client-Id"))
        XCTAssertNil(downgradeReq.value(forHTTPHeaderField: "CF-Access-Client-Secret"))
    }

    func testTruncatedStreamFailsAndClearAllRespectsPinnedEntries() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-trunc-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockFileURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: session
        )
        // Server declares Content-Length: 1000 but closes after 100 bytes.
        MockFileURLProtocol.handler = { req in
            let resp = HTTPURLResponse(url: req.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "1000"])!
            return (resp, [Data(repeating: 1, count: 100)])
        }

        let cache = FileCache(rootURL: dir)
        let desc = FileDescriptor(id: "short-body", name: "report.pdf", source: .remote(ref: "files/short"))
        do {
            _ = try await cache.resolve(desc, client: client)
            XCTFail("Expected truncated response to fail")
        } catch let err as APIError {
            XCTAssertEqual(err, .offline)
        }
        let statsAfterTrunc = await cache.stats()
        XCTAssertEqual(statsAfterTrunc.fileCount, 0)

        // clearAll keeps pinned entries and removes unpinned ones.
        let pinnedURL = try await cache.store(data: Data("open".utf8), forKey: "open-video", fileName: "clip.mp4")
        let otherURL = try await cache.store(data: Data("idle".utf8), forKey: "idle-doc", fileName: "old.pdf")
        await cache.pin(key: "open-video")
        await cache.clearAll()
        XCTAssertTrue(FileManager.default.fileExists(atPath: pinnedURL.path))
        XCTAssertFalse(FileManager.default.fileExists(atPath: otherURL.path))
        await cache.repin(old: "open-video", new: nil)
        await cache.clearAll()
        XCTAssertFalse(FileManager.default.fileExists(atPath: pinnedURL.path))
    }

    @MainActor
    func testHTMLSubresourceBlockingContentRuleListCompilesAndInjectsCSPSafely() async throws {
        // Verify CSP injection ignores commented `<head>` and `<header>` tags.
        let commented = "<!-- <head> --><header>top</header><head><title>x</title></head>"
        let injected = HTMLSandboxPolicy.injectCSP(into: commented)
        XCTAssertTrue(injected.contains("<head>\(HTMLSandboxPolicy.cspMetaTag)<title>"))
        XCTAssertFalse(injected.contains("<!-- <head>\(HTMLSandboxPolicy.cspMetaTag)"))

        let headerOnly = "<header>hi</header><p>body</p>"
        XCTAssertTrue(HTMLSandboxPolicy.injectCSP(into: headerOnly).hasPrefix(HTMLSandboxPolicy.cspMetaTag))

        // Verify the exact WKContentRuleList JSON compiles with zero errors on WebKit's engine.
        let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-wk-rules-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: tmpDir) }
        guard let store = WKContentRuleListStore(url: tmpDir) else {
            throw XCTSkip("WKContentRuleListStore unavailable")
        }
        let compiled: WKContentRuleList = try await withCheckedThrowingContinuation { cont in
            store.compileContentRuleList(
                forIdentifier: "ax-test-block-rules",
                encodedContentRuleList: HTMLSandboxPolicy.blockSubresourcesRuleJSON
            ) { list, err in
                if let err { cont.resume(throwing: err) }
                else if let list { cont.resume(returning: list) }
                else { cont.resume(throwing: NSError(domain: "test", code: 1)) }
            }
        }
        XCTAssertNotNil(compiled)
    }

    func testAppStoreUnpairClearsFileCacheAndCancellationCleansPartFiles() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-unpair-\(UUID().uuidString)", isDirectory: true)
        let eventDir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-events-\(UUID().uuidString)", isDirectory: true)
        defer {
            try? FileManager.default.removeItem(at: dir)
            try? FileManager.default.removeItem(at: eventDir)
        }

        let tempCache = FileCache(rootURL: dir)
        let pinnedPath = try await tempCache.store(data: Data("sensitive".utf8), forKey: "att-secret", fileName: "tax.pdf")
        // Even if a file is currently pinned open in a viewer, unpair() must force-purge everything.
        await tempCache.pin(key: "att-secret")
        let before = await tempCache.stats()
        XCTAssertEqual(before.fileCount, 1)

        // Isolate credentials & event cache completely so the test never reads host credentials or calls a real server.
        let store = await AppStore(
            cache: EventCache(directory: eventDir),
            fileCache: tempCache,
            loadCredentials: { nil },
            clearCredentials: {}
        )
        await store.unpair()
        let after = await tempCache.stats()
        XCTAssertEqual(after.fileCount, 0)
        XCTAssertFalse(FileManager.default.fileExists(atPath: pinnedPath.path))

        // Streaming cancellation cleans up `.part` files and throws CancellationError.
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SlowMockFileURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: session
        )
        let desc = FileDescriptor(id: "cancel-me", name: "movie.mp4", source: .remote(ref: "files/slow"))
        let task = Task {
            try await tempCache.resolve(desc, client: client)
        }
        try await Task.sleep(for: .milliseconds(80))
        task.cancel()
        do {
            _ = try await task.value
            XCTFail("Expected CancellationError")
        } catch is CancellationError {
            // expected
        }
        let statsAfterCancel = await tempCache.stats()
        XCTAssertEqual(statsAfterCancel.fileCount, 0)
        // Verify no `.part` files were leaked anywhere in the cache directory.
        let enumerator = FileManager.default.enumerator(at: dir, includingPropertiesForKeys: nil)
        let leakedParts = (enumerator?.allObjects as? [URL] ?? []).filter { $0.lastPathComponent.hasSuffix(".part") }
        XCTAssertTrue(leakedParts.isEmpty, "Cancelled download leaked .part files: \(leakedParts)")
    }

    func testGzipCompressedSmallResponseSucceedsAndConcurrentResolveCoalesces() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-gzip-coal-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [MockFileURLProtocol.self]
        let session = URLSession(configuration: config)
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: session
        )

        let hits = LockedBox(0)
        MockFileURLProtocol.handler = { req in
            hits.modify { $0 += 1 }
            // Small JSON with Content-Encoding: gzip where wire Content-Length (50) > decompressed payload (11 bytes).
            let body = Data("{\"ok\":true}".utf8)
            let resp = HTTPURLResponse(
                url: req.url!,
                statusCode: 200,
                httpVersion: nil,
                headerFields: ["Content-Length": "50", "Content-Encoding": "gzip"]
            )!
            return (resp, [body])
        }

        let cache = FileCache(rootURL: dir)
        let desc = FileDescriptor(id: "gzip-small", name: "tiny.json", source: .remote(ref: "files/tiny"))
        let url = try await cache.resolve(desc, client: client)
        XCTAssertEqual(try Data(contentsOf: url), Data("{\"ok\":true}".utf8))

        // Concurrent resolves for the same key share one download.
        hits.set(0)
        let slowConfig = URLSessionConfiguration.ephemeral
        slowConfig.protocolClasses = [DelayedSuccessURLProtocol.self]
        let slowClient = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: URLSession(configuration: slowConfig)
        )
        DelayedSuccessURLProtocol.requestCount.set(0)
        let sharedDesc = FileDescriptor(id: "shared-key", name: "doc.pdf", source: .remote(ref: "files/shared"))
        async let u1 = cache.resolve(sharedDesc, client: slowClient)
        async let u2 = cache.resolve(sharedDesc, client: slowClient)
        let (r1, r2) = try await (u1, u2)
        XCTAssertEqual(r1, r2)
        XCTAssertEqual(DelayedSuccessURLProtocol.requestCount.get(), 1)
    }

    func testImageRefStripsQueryTokenAndEmptyZipAndLargeOOXMLDetectFromDisk() throws {
        // Query string tokens must be stripped from filename and must not break `.gif` detection.
        let desc = FileDescriptor.from(imageRef: "https://cdn.example.com/path/anim.gif?token=secret123#frag")
        XCTAssertEqual(desc.name, "anim.gif")
        XCTAssertEqual(desc.fileExtension, "gif")
        XCTAssertNil(desc.contentType)
        XCTAssertTrue(FileTypeDetector.isAnimatedImage(fileName: desc.name, contentType: desc.contentType))

        // Empty valid ZIP archive on disk returns [] rather than throwing `.truncatedArchive`.
        let emptyZip = Self.makeZip(entries: [])
        let emptyURL = FileManager.default.temporaryDirectory.appendingPathComponent("empty-\(UUID().uuidString).zip")
        defer { try? FileManager.default.removeItem(at: emptyURL) }
        try emptyZip.write(to: emptyURL)
        XCTAssertEqual(try ZipInspector.list(url: emptyURL), [])

        // Extensionless OOXML PPTX larger than 4 KB is still detected via `detectFromLocalFile`.
        let largePptx = Self.makeZip(entries: [
            ("[Content_Types].xml", Data(repeating: 0x20, count: 6000)),
            ("ppt/slides/slide1.xml", Data("<p:sld/>".utf8)),
        ])
        XCTAssertGreaterThan(largePptx.count, 4096)
        let noExtURL = FileManager.default.temporaryDirectory.appendingPathComponent("upload-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: noExtURL) }
        try largePptx.write(to: noExtURL)
        XCTAssertEqual(FileTypeDetector.detectFromLocalFile(url: noExtURL, fileName: "upload"), .presentation)
    }

    func testPinRefcountRemainsBalancedAcrossRepeatedPinUnpin() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-pin-ref-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let cache = FileCache(rootURL: dir, policy: FileCachePolicy(maxSingleFileBytes: 1000, maxTotalCacheBytes: 1200))
        let u1 = try await cache.store(data: Data(repeating: 1, count: 700), forKey: "k-pin", fileName: "a.bin")
        await cache.pin(key: "k-pin")
        await cache.pin(key: "k-pin")
        await cache.unpin(key: "k-pin") // refcount == 1, still pinned
        await cache.clearAll()
        XCTAssertTrue(FileManager.default.fileExists(atPath: u1.path))

        await cache.unpin(key: "k-pin") // refcount == 0, now clearable
        await cache.clearAll()
        XCTAssertFalse(FileManager.default.fileExists(atPath: u1.path))
    }

    func testForcedClearCancelsProgressDownloadAndLeavesRootEmpty() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-r4-purge-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [SlowMockFileURLProtocol.self]
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: URLSession(configuration: config)
        )
        let cache = FileCache(rootURL: dir)
        let desc = FileDescriptor(id: "r4-purge", name: "secret.pdf", source: .remote(ref: "files/slow-secret"))
        let sawProgress = LockedBox(false)

        let task = Task {
            try await cache.resolve(desc, client: client) { _ in
                sawProgress.set(true)
            }
        }
        try await Task.sleep(for: .milliseconds(80))
        await cache.clearAll(force: true)

        do {
            _ = try await task.value
            XCTFail("Expected CancellationError after forced clearAll")
        } catch is CancellationError {
            // expected
        }
        // Wait briefly to confirm no late completion recreates cache files on disk.
        try await Task.sleep(for: .milliseconds(60))
        let stats = await cache.stats()
        XCTAssertEqual(stats.fileCount, 0)
        let items = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
        XCTAssertTrue(items.isEmpty, "rootURL should stay empty after forced clearAll, found: \(items)")
    }

    func testCoalescedProgressFanoutIndividualCancelAndImmediateRetry() async throws {
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-r4-coal-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }

        let slowConfig = URLSessionConfiguration.ephemeral
        slowConfig.protocolClasses = [DelayedSuccessURLProtocol.self]
        let slowClient = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: URLSession(configuration: slowConfig)
        )
        DelayedSuccessURLProtocol.requestCount.set(0)

        let cache = FileCache(rootURL: dir)
        let desc = FileDescriptor(id: "r4-shared", name: "slides.pdf", source: .remote(ref: "files/r4-shared"))
        let w2ProgressCount = LockedBox(0)

        let w1 = Task {
            try await cache.resolve(desc, client: slowClient) { _ in }
        }
        let w2 = Task {
            try await cache.resolve(desc, client: slowClient) { _ in
                w2ProgressCount.modify { $0 += 1 }
            }
        }

        // Cancel waiter 1 early: waiter 1 must reject promptly while waiter 2 finishes on the same single request.
        try await Task.sleep(for: .milliseconds(30))
        w1.cancel()
        do {
            _ = try await w1.value
            XCTFail("Waiter 1 should have thrown CancellationError")
        } catch is CancellationError {
            // expected
        }

        let url2 = try await w2.value
        XCTAssertTrue(FileManager.default.fileExists(atPath: url2.path))
        XCTAssertEqual(DelayedSuccessURLProtocol.requestCount.get(), 1)
        XCTAssertGreaterThan(w2ProgressCount.get(), 0)

        // Immediate retry after a failed coalesced download must issue a fresh request (no stale cached failure).
        let flakyConfig = URLSessionConfiguration.ephemeral
        flakyConfig.protocolClasses = [FlakyThenSuccessURLProtocol.self]
        let flakyClient = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: URLSession(configuration: flakyConfig)
        )
        FlakyThenSuccessURLProtocol.attempt.set(0)
        let flakyDesc = FileDescriptor(id: "r4-flaky", name: "retry.txt", source: .remote(ref: "files/flaky"))

        do {
            _ = try await cache.resolve(flakyDesc, client: flakyClient) { _ in }
            XCTFail("First attempt should fail with 500")
        } catch {
            // expected first failure
        }
        let retryURL = try await cache.resolve(flakyDesc, client: flakyClient) { _ in }
        XCTAssertEqual(try Data(contentsOf: retryURL), Data("ok-retry".utf8))
        XCTAssertEqual(FlakyThenSuccessURLProtocol.attempt.get(), 2)
    }

    func testDetectFromLocalFileLargeKoreanAndZipAndDevImageAndBomCSV() throws {
        // 1. >4 KB extensionless Korean UTF-8 file where byte 4096 cuts mid-character must still detect as `.text`.
        let repeatedKorean = String(repeating: "한글텍스트", count: 400) // 400 * 15 = 6000 bytes; 4096 % 3 == 1
        let koreanURL = FileManager.default.temporaryDirectory.appendingPathComponent("korean-noext-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: koreanURL) }
        try Data(repeatedKorean.utf8).write(to: koreanURL)
        XCTAssertEqual(FileTypeDetector.detectFromLocalFile(url: koreanURL, fileName: "notes"), .text)

        // 2. Explicit `.zip` archive containing a `word/` folder must stay `.archive` (not hijacked as `.document`).
        let regularZip = Self.makeZip(entries: [
            ("word/document.xml", Data("<note/>".utf8)),
        ])
        let zipURL = FileManager.default.temporaryDirectory.appendingPathComponent("backup-\(UUID().uuidString).zip")
        defer { try? FileManager.default.removeItem(at: zipURL) }
        try regularZip.write(to: zipURL)
        XCTAssertEqual(FileTypeDetector.detectFromLocalFile(url: zipURL, fileName: "backup.zip"), .archive)

        // 3. `FileDescriptor.from(devImage:)` only defaults contentType to image/png when falling back to synthetic `.png`.
        let jpgDev = DevImageRef(id: "img1", url: "dev/attach/img1", name: "photo.jpg")
        XCTAssertNil(FileDescriptor.from(devImage: jpgDev).contentType)
        let namelessDev = DevImageRef(id: "img2", url: "dev/attach/img2", name: nil)
        XCTAssertEqual(FileDescriptor.from(devImage: namelessDev).contentType, "image/png")

        // 4. UTF-8 BOM CSV (Excel "CSV UTF-8") strips leading BOM so quoted first header cell parses cleanly.
        var bomCSV = Data([0xEF, 0xBB, 0xBF])
        bomCSV.append(Data("\"이름, 직책\",부서\r\n\"김, 테오\",개발".utf8))
        let decoded = try XCTUnwrap(TextDecoder.decode(bomCSV))
        XCTAssertFalse(decoded.hasPrefix("\u{FEFF}"))
        let rows = CSVParser.parse(decoded)
        XCTAssertEqual(rows, [["이름, 직책", "부서"], ["김, 테오", "개발"]])
    }

    func testCancelledAndStaleGenerationRemoteStreamDoesNotRecreateRootAndIsOwnURLSchemeUpgrade() async throws {
        // 1. Pre-cancelled task calling resolve(.remote) must not create rootURL or start a network request.
        let cancelDir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-r5-cancel-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: cancelDir) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [DelayedSuccessURLProtocol.self]
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: URLSession(configuration: config)
        )
        DelayedSuccessURLProtocol.requestCount.set(0)
        let cache = FileCache(rootURL: cancelDir)
        let desc = FileDescriptor(id: "r5-cancel", name: "secret.bin", source: .remote(ref: "files/r5-cancel"))

        let cancelledTask = Task<URL, Error> {
            await Task.yield()
            return try await cache.resolve(desc, client: client)
        }
        cancelledTask.cancel()
        do {
            _ = try await cancelledTask.value
            XCTFail("Expected CancellationError for pre-cancelled resolve(.remote)")
        } catch is CancellationError {
            // expected
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: cancelDir.path), "Cancelled resolve(.remote) must not create rootURL")

        // 2. streamToCache called with a stale expectedGeneration (after clearAll(force: true)) must throw CancellationError
        //    and leave rootURL absent without hitting the network.
        await cache.clearAll(force: true)
        let req = try client.downloadRequest(for: "files/r5-stale")
        do {
            _ = try await cache.streamToCache(
                request: req,
                session: client.urlSession,
                validate: { try client.validateResponse($0, data: $1) },
                key: "stale-key",
                fileName: "stale.bin",
                expectedGeneration: 0
            )
            XCTFail("Expected CancellationError for stale expectedGeneration")
        } catch is CancellationError {
            // expected
        }
        XCTAssertFalse(FileManager.default.fileExists(atPath: cancelDir.path), "Stale generation streamToCache must not recreate rootURL")
        XCTAssertEqual(DelayedSuccessURLProtocol.requestCount.get(), 0)

        // 3. APIClient.isOwnURL allows same-host http -> https upgrade, blocks https -> http downgrade and external hosts.
        let httpClient = APIClient(config: ServerConfig(baseURL: URL(string: "http://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"))
        XCTAssertTrue(httpClient.isOwnURL(URL(string: "http://ax.local/files/1")!))
        XCTAssertTrue(httpClient.isOwnURL(URL(string: "https://ax.local/files/1")!))
        XCTAssertFalse(httpClient.isOwnURL(URL(string: "https://evil.example/files/1")!))

        let httpsClient = APIClient(config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"))
        XCTAssertTrue(httpsClient.isOwnURL(URL(string: "https://ax.local/files/1")!))
        XCTAssertFalse(httpsClient.isOwnURL(URL(string: "http://ax.local/files/1")!))
        XCTAssertFalse(httpsClient.isOwnURL(URL(string: "https://ax.local:8443/files/1")!))
    }

    func testThumbnailPrefetchPolicyExpensiveNetworkCoalescingAndSFTPDecision() async throws {
        // 1. Expensive or constrained networks never auto-prefetch thumbnails; cap is 2 MB.
        XCTAssertFalse(FileThumbnailPolicy.shouldAutoPrefetch(kind: .pdf, size: 500_000, isExpensiveNetwork: true, isConstrainedNetwork: false))
        XCTAssertFalse(FileThumbnailPolicy.shouldAutoPrefetch(kind: .pdf, size: 500_000, isExpensiveNetwork: false, isConstrainedNetwork: true))
        XCTAssertFalse(FileThumbnailPolicy.shouldAutoPrefetch(kind: .pdf, size: 3 * 1_048_576, isExpensiveNetwork: false, isConstrainedNetwork: false))
        XCTAssertFalse(FileThumbnailPolicy.shouldAutoPrefetch(kind: .pdf, size: nil, isExpensiveNetwork: false, isConstrainedNetwork: false))
        XCTAssertFalse(FileThumbnailPolicy.shouldAutoPrefetch(kind: .video, size: 500_000, isExpensiveNetwork: false, isConstrainedNetwork: false))
        XCTAssertTrue(FileThumbnailPolicy.shouldAutoPrefetch(kind: .pdf, size: 1_500_000, isExpensiveNetwork: false, isConstrainedNetwork: false))
        XCTAssertTrue(FileThumbnailPolicy.shouldAutoPrefetch(kind: .presentation, size: FileThumbnailPolicy.autoPrefetchMaxBytes, isExpensiveNetwork: false, isConstrainedNetwork: false))

        // 2. SFTP fetch truncation / limit decision logic.
        let autoLimit = 15 * 1_048_576
        let maxLimit = 150 * 1_048_576
        XCTAssertEqual(SFTPFetchDecision.evaluate(receivedBytes: 1024, reportedTotal: 1024, fetchLimit: autoLimit, maxAllowedLimit: maxLimit), .complete)
        XCTAssertEqual(SFTPFetchDecision.evaluate(receivedBytes: autoLimit, reportedTotal: 40 * 1_048_576, fetchLimit: autoLimit, maxAllowedLimit: maxLimit), .truncatedRetryable)
        XCTAssertEqual(SFTPFetchDecision.evaluate(receivedBytes: 0, reportedTotal: 200 * 1_048_576, fetchLimit: autoLimit, maxAllowedLimit: maxLimit), .exceededMaxLimit)
        XCTAssertEqual(SFTPFetchDecision.evaluate(receivedBytes: maxLimit, reportedTotal: nil, fetchLimit: maxLimit, maxAllowedLimit: maxLimit), .exceededMaxLimit)
        XCTAssertEqual(SFTPFetchDecision.evaluate(receivedBytes: autoLimit, reportedTotal: nil, fetchLimit: autoLimit, maxAllowedLimit: maxLimit), .truncatedRetryable)

        // 3. Prefetch with allowsExpensive=false propagates flags to URLRequest AND coalesces with a concurrent user tap.
        let dir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-r6-prefetch-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: dir) }
        let config = URLSessionConfiguration.ephemeral
        config.protocolClasses = [DelayedSuccessURLProtocol.self]
        let client = APIClient(
            config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"),
            session: URLSession(configuration: config)
        )
        DelayedSuccessURLProtocol.requestCount.set(0)
        DelayedSuccessURLProtocol.lastAllowsExpensive.set(true)
        DelayedSuccessURLProtocol.lastAllowsConstrained.set(true)

        let cache = FileCache(rootURL: dir)
        let desc = FileDescriptor(id: "r6-pdf", name: "deck.pdf", size: 1_000_000, source: .remote(ref: "files/r6-pdf"))

        let prefetch = Task {
            try await cache.resolve(
                desc,
                client: client,
                maxBytesOverride: FileThumbnailPolicy.autoPrefetchMaxBytes,
                allowsExpensiveNetworkAccess: false,
                allowsConstrainedNetworkAccess: false
            )
        }
        try await Task.sleep(for: .milliseconds(25))
        let userTap = Task {
            try await cache.resolve(desc, client: client) { _ in }
        }

        let u1 = try await prefetch.value
        let u2 = try await userTap.value
        XCTAssertEqual(u1, u2)
        XCTAssertEqual(DelayedSuccessURLProtocol.requestCount.get(), 1, "Prefetch + user tap should coalesce into 1 download")
        XCTAssertFalse(DelayedSuccessURLProtocol.lastAllowsExpensive.get())
        XCTAssertFalse(DelayedSuccessURLProtocol.lastAllowsConstrained.get())

        // 4. cachedURL(..., touch: false) must not advance mtime, while touch: true does.
        let t0 = Date(timeIntervalSince1970: 1_700_000_000)
        let clock = LockedBox(t0)
        let touchDir = FileManager.default.temporaryDirectory.appendingPathComponent("ax-r7-touch-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: touchDir) }
        let touchCache = FileCache(rootURL: touchDir, now: { clock.get() })
        let stored = try await touchCache.store(data: Data("hello".utf8), forKey: "k1", fileName: "a.txt")
        clock.set(t0.addingTimeInterval(3600))
        _ = await touchCache.cachedURL(forKey: "k1", fileName: "a.txt", touch: false)
        let mtimeNoTouch = (try FileManager.default.attributesOfItem(atPath: stored.path)[.modificationDate] as? Date)
        XCTAssertEqual(mtimeNoTouch?.timeIntervalSince1970 ?? 0, t0.timeIntervalSince1970, accuracy: 1.0)
        _ = await touchCache.cachedURL(forKey: "k1", fileName: "a.txt", touch: true)
        let mtimeTouched = (try FileManager.default.attributesOfItem(atPath: stored.path)[.modificationDate] as? Date)
        XCTAssertEqual(mtimeTouched?.timeIntervalSince1970 ?? 0, t0.addingTimeInterval(3600).timeIntervalSince1970, accuracy: 1.0)

        // 5. Attachment.isImage gives precedence to explicit filename extension and excludes SVG.
        let txtMislabelledAsPng = Attachment(id: "a1", name: "notes.txt", contentType: "image/png", size: 10, url: "files/1")
        XCTAssertFalse(txtMislabelledAsPng.isImage)
        let svgAtt = Attachment(id: "a2", name: "diagram.svg", contentType: "image/svg+xml", size: 10, url: "files/2")
        XCTAssertFalse(svgAtt.isImage)
        let pngAtt = Attachment(id: "a3", name: "photo.png", contentType: "image/png", size: 10, url: "files/3")
        XCTAssertTrue(pngAtt.isImage)

        // 6. APIClient.isOwnURL rejects hostless URLs.
        let httpsClient = APIClient(config: ServerConfig(baseURL: URL(string: "https://ax.local")!, token: "tok", deviceId: "d1", deviceName: "T"))
        XCTAssertFalse(httpsClient.isOwnURL(URL(string: "file:///etc/passwd")!))
        XCTAssertFalse(httpsClient.isOwnURL(URL(string: "mailto:user@ax.local")!))
    }

    // MARK: - Helpers

    /// Builds a valid uncompressed (STORE, method 0) ZIP archive in pure Swift for testing.
    static func makeZip(entries: [(String, Data)]) -> Data {
        var localData = Data()
        var centralDir = Data()
        var offsets: [UInt32] = []

        func appendU16(_ d: inout Data, _ v: UInt16) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { d.append(contentsOf: $0) }
        }
        func appendU32(_ d: inout Data, _ v: UInt32) {
            var le = v.littleEndian
            withUnsafeBytes(of: &le) { d.append(contentsOf: $0) }
        }

        for (name, body) in entries {
            let nameData = Data(name.utf8)
            offsets.append(UInt32(localData.count))
            // Local file header
            appendU32(&localData, 0x0403_4b50)
            appendU16(&localData, 20) // version needed
            appendU16(&localData, 0)  // flags
            appendU16(&localData, 0)  // store
            appendU16(&localData, 0)  // mod time
            appendU16(&localData, 0)  // mod date
            appendU32(&localData, 0)  // crc32 (unused by listing)
            appendU32(&localData, UInt32(body.count))
            appendU32(&localData, UInt32(body.count))
            appendU16(&localData, UInt16(nameData.count))
            appendU16(&localData, 0)  // extra len
            localData.append(nameData)
            localData.append(body)
        }

        let cdOffset = UInt32(localData.count)
        for (idx, (name, body)) in entries.enumerated() {
            let nameData = Data(name.utf8)
            appendU32(&centralDir, 0x0201_4b50)
            appendU16(&centralDir, 20)
            appendU16(&centralDir, 20)
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU32(&centralDir, 0)
            appendU32(&centralDir, UInt32(body.count))
            appendU32(&centralDir, UInt32(body.count))
            appendU16(&centralDir, UInt16(nameData.count))
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU16(&centralDir, 0)
            appendU32(&centralDir, 0)
            appendU32(&centralDir, offsets[idx])
            centralDir.append(nameData)
        }

        var eocd = Data()
        appendU32(&eocd, 0x0605_4b50)
        appendU16(&eocd, 0)
        appendU16(&eocd, 0)
        appendU16(&eocd, UInt16(entries.count))
        appendU16(&eocd, UInt16(entries.count))
        appendU32(&eocd, UInt32(centralDir.count))
        appendU32(&eocd, cdOffset)
        appendU16(&eocd, 0)

        var out = Data()
        out.append(localData)
        out.append(centralDir)
        out.append(eocd)
        return out
    }
}

private final class TestClock: @unchecked Sendable {
    private let lock = NSLock()
    private var date: Date
    init(now: Date) { self.date = now }
    var current: Date { lock.lock(); defer { lock.unlock() }; return date }
    func advance(by seconds: TimeInterval) { lock.lock(); date = date.addingTimeInterval(seconds); lock.unlock() }
}

private final class LockedBox<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T
    init(_ value: T) { self.value = value }
    func get() -> T { lock.lock(); defer { lock.unlock() }; return value }
    func set(_ newValue: T) { lock.lock(); value = newValue; lock.unlock() }
    func modify(_ body: (inout T) -> Void) { lock.lock(); body(&value); lock.unlock() }
}

private final class MockFileURLProtocol: URLProtocol, @unchecked Sendable {
    nonisolated(unsafe) static var handler: ((URLRequest) -> (HTTPURLResponse, [Data]))?
    nonisolated(unsafe) static var redirectHandler: ((URLRequest) -> (HTTPURLResponse, URL?, [Data]?))?

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        if let redirectHandler = Self.redirectHandler {
            let (response, redirectURL, chunks) = redirectHandler(request)
            if let redirectURL {
                var nextReq = request
                nextReq.url = redirectURL
                client?.urlProtocol(self, wasRedirectedTo: nextReq, redirectResponse: response)
                return
            }
            client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
            for chunk in (chunks ?? []) where !chunk.isEmpty {
                client?.urlProtocol(self, didLoad: chunk)
            }
            client?.urlProtocolDidFinishLoading(self)
            return
        }
        guard let handler = Self.handler else {
            client?.urlProtocol(self, didFailWithError: URLError(.badServerResponse))
            return
        }
        let (response, chunks) = handler(request)
        client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        for chunk in chunks where !chunk.isEmpty {
            client?.urlProtocol(self, didLoad: chunk)
        }
        client?.urlProtocolDidFinishLoading(self)
    }

    override func stopLoading() {}
}

private final class SlowMockFileURLProtocol: URLProtocol, @unchecked Sendable {
    private let stopped = LockedBox(false)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "100000"])!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: Data(repeating: 1, count: 512))
        // Keep streaming slowly until cancelled by stopLoading().
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.5) { [weak self] in
            guard let self, !self.stopped.get() else { return }
            self.client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {
        stopped.set(true)
    }
}

private final class DelayedSuccessURLProtocol: URLProtocol, @unchecked Sendable {
    static let requestCount = LockedBox(0)
    static let lastAllowsExpensive = LockedBox(true)
    static let lastAllowsConstrained = LockedBox(true)
    private let stopped = LockedBox(false)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        Self.requestCount.modify { $0 += 1 }
        Self.lastAllowsExpensive.set(request.allowsExpensiveNetworkAccess)
        Self.lastAllowsConstrained.set(request.allowsConstrainedNetworkAccess)
        let body = Data("%PDF-1.4\nhello".utf8)
        let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "\(body.count)"])!
        DispatchQueue.global().asyncAfter(deadline: .now() + 0.12) { [weak self] in
            guard let self, !self.stopped.get() else { return }
            self.client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            self.client?.urlProtocol(self, didLoad: body)
            self.client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() { stopped.set(true) }
}

private final class FlakyThenSuccessURLProtocol: URLProtocol, @unchecked Sendable {
    static let attempt = LockedBox(0)
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
        var n = 0
        Self.attempt.modify {
            $0 += 1
            n = $0
        }
        if n == 1 {
            let resp = HTTPURLResponse(url: request.url!, statusCode: 500, httpVersion: nil, headerFields: nil)!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocolDidFinishLoading(self)
        } else {
            let body = Data("ok-retry".utf8)
            let resp = HTTPURLResponse(url: request.url!, statusCode: 200, httpVersion: nil, headerFields: ["Content-Length": "\(body.count)"])!
            client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
            client?.urlProtocol(self, didLoad: body)
            client?.urlProtocolDidFinishLoading(self)
        }
    }

    override func stopLoading() {}
}
