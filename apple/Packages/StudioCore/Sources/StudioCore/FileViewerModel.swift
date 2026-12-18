import Foundation

/// Universal file category used by `FileViewer` to pick the best native renderer and chrome.
public enum ViewerFileKind: String, Codable, Hashable, Sendable, CaseIterable {
    case image
    case pdf
    case presentation
    case document
    case spreadsheet
    case csv
    case video
    case audio
    case markdown
    case html
    case code
    case text
    case archive
    case other

    /// Korean label shown in viewer badges and cards.
    public var koreanLabel: String {
        switch self {
        case .image: "이미지"
        case .pdf: "PDF"
        case .presentation: "프레젠테이션"
        case .document: "문서"
        case .spreadsheet: "스프레드시트"
        case .csv: "표 (CSV)"
        case .video: "동영상"
        case .audio: "오디오"
        case .markdown: "마크다운"
        case .html: "웹 페이지"
        case .code: "코드"
        case .text: "텍스트"
        case .archive: "압축 파일"
        case .other: "파일"
        }
    }

    /// Default SF Symbol representing this kind.
    public var symbol: String {
        switch self {
        case .image: "photo"
        case .pdf: "doc.richtext"
        case .presentation: "rectangle.on.rectangle.angled"
        case .document: "doc.text.fill"
        case .spreadsheet, .csv: "tablecells"
        case .video: "film"
        case .audio: "waveform"
        case .markdown: "doc.richtext.fill"
        case .html: "globe"
        case .code: "chevron.left.forwardslash.chevron.right"
        case .text: "doc.plaintext"
        case .archive: "doc.zipper"
        case .other: "doc"
        }
    }

    /// Whether the default viewer uses QuickLook (Office/iWork/unknown binary documents).
    public var prefersQuickLook: Bool {
        switch self {
        case .presentation, .document, .spreadsheet, .other: true
        default: false
        }
    }

    /// Whether QuickLookThumbnailing can render a meaningful visual preview card.
    public var supportsThumbnail: Bool {
        switch self {
        case .image, .pdf, .presentation, .document, .spreadsheet, .video: true
        default: false
        }
    }

    /// Whether the file is a text-based format that can be inspected as UTF-8 text.
    public var isTextLike: Bool {
        switch self {
        case .markdown, .html, .code, .text, .csv: true
        default: false
        }
    }

    /// Whether this kind uses AVKit playback.
    public var isMedia: Bool { self == .video || self == .audio }
}

/// Detects `ViewerFileKind` from file extension, MIME type, filename conventions, and optional magic bytes.
public enum FileTypeDetector {
    public static let imageExtensions: Set<String> = [
        "png", "jpg", "jpeg", "heic", "heif", "gif", "webp", "tiff", "tif", "bmp", "ico", "avif",
    ]
    public static let presentationExtensions: Set<String> = ["ppt", "pptx", "key", "odp", "pps", "ppsx"]
    public static let documentExtensions: Set<String> = ["doc", "docx", "pages", "rtf", "rtfd", "hwp", "hwpx", "odt"]
    public static let spreadsheetExtensions: Set<String> = ["xls", "xlsx", "numbers", "ods"]
    public static let csvExtensions: Set<String> = ["csv", "tsv"]
    public static let videoExtensions: Set<String> = ["mp4", "mov", "m4v", "webm", "mkv", "avi", "mts"]
    public static let audioExtensions: Set<String> = ["mp3", "m4a", "wav", "aac", "flac", "ogg", "aiff", "aif", "caf", "opus"]
    public static let markdownExtensions: Set<String> = ["md", "markdown", "mdown", "mkd", "mdx"]
    public static let htmlExtensions: Set<String> = ["html", "htm", "xhtml", "svg"]
    public static let archiveExtensions: Set<String> = ["zip", "jar", "ipa", "epub", "gz", "tgz", "tar", "bz2", "xz", "7z", "rar"]
    public static let codeExtensions: Set<String> = [
        "swift", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "kt", "kts",
        "rb", "php", "c", "h", "cpp", "hpp", "cc", "cxx", "m", "mm", "cs",
        "sh", "zsh", "bash", "fish", "sql", "css", "scss", "less", "xml", "plist",
        "yaml", "yml", "toml", "ini", "conf", "cfg", "env", "json", "jsonl", "ndjson",
        "graphql", "gql", "proto", "gradle", "properties", "xcconfig", "pbxproj",
        "vue", "svelte", "lua", "r", "dart", "zig", "ex", "exs", "tf", "hcl",
    ]
    public static let textExtensions: Set<String> = ["txt", "log", "out", "err", "diff", "patch", "srt", "vtt", "ics", "text"]

    private static let extensionlessCodeNames: Set<String> = [
        "makefile", "dockerfile", "podfile", "gemfile", "procfile", "brewfile", "fastfile", "cartfile", "vagrantfile", "jenkinsfile",
    ]
    private static let extensionlessTextNames: Set<String> = [
        "readme", "license", "licence", "changelog", "authors", "notice", "todo", "copying",
    ]
    private static let dotCodeNames: Set<String> = [
        ".gitignore", ".gitattributes", ".env", ".env.local", ".env.example", ".editorconfig",
        ".prettierrc", ".eslintrc", ".npmrc", ".zshrc", ".bashrc", ".profile", ".dockerignore",
    ]

    /// Detects the viewer file kind from filename, optional MIME type, and optional leading bytes.
    /// Extension takes precedence over generic MIME types (like `application/octet-stream`), while
    /// specific MIME types and magic bytes resolve extensionless or misnamed files.
    public static func detect(fileName: String, contentType: String? = nil, data: Data? = nil) -> ViewerFileKind {
        let base = (fileName as NSString).lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
        let lowerName = base.lowercased()
        let ext = (base as NSString).pathExtension.lowercased()

        // 1. TypeScript `.ts` collides with MPEG-TS video; disambiguate via MIME or bytes.
        if ext == "ts" {
            if let ct = contentType?.lowercased(), ct.hasPrefix("video/") { return .video }
            if let data, data.count >= 189 {
                let start = data.startIndex
                if data[start] == 0x47, data[start + 188] == 0x47 { return .video }
            }
            return .code
        }

        // 2. Known extensions
        if !ext.isEmpty {
            if let byExt = detectByExtension(ext) { return byExt }
        }

        // 3. Extensionless & dotfile conventions
        if dotCodeNames.contains(lowerName) || extensionlessCodeNames.contains(lowerName) { return .code }
        if extensionlessTextNames.contains(lowerName) { return .text }

        // 4. MIME content type
        if let ct = contentType?.lowercased(), let byMime = detectByMIME(ct) {
            return byMime
        }

        // 5. Magic bytes sniffing
        if let data, !data.isEmpty, let byMagic = sniff(data: data) {
            return byMagic
        }

        return .other
    }

    public static func detectByExtension(_ ext: String) -> ViewerFileKind? {
        let e = ext.lowercased()
        if e == "pdf" { return .pdf }
        if e == "ts" { return .code }
        if imageExtensions.contains(e) { return .image }
        if presentationExtensions.contains(e) { return .presentation }
        if documentExtensions.contains(e) { return .document }
        if spreadsheetExtensions.contains(e) { return .spreadsheet }
        if csvExtensions.contains(e) { return .csv }
        if videoExtensions.contains(e) { return .video }
        if audioExtensions.contains(e) { return .audio }
        if markdownExtensions.contains(e) { return .markdown }
        if htmlExtensions.contains(e) { return .html }
        if codeExtensions.contains(e) { return .code }
        if textExtensions.contains(e) { return .text }
        if archiveExtensions.contains(e) { return .archive }
        return nil
    }

    public static func detectByMIME(_ rawMime: String) -> ViewerFileKind? {
        let mime = rawMime.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
        guard !mime.isEmpty, mime != "application/octet-stream", mime != "binary/octet-stream" else { return nil }
        if mime == "image/svg+xml" { return .html }
        if mime.hasPrefix("image/") { return .image }
        if mime == "application/pdf" { return .pdf }
        if mime.contains("presentationml") || mime == "application/vnd.ms-powerpoint" || mime.contains("keynote") { return .presentation }
        if mime.contains("wordprocessingml") || mime == "application/msword" || mime == "application/rtf" || mime == "text/rtf" || mime.contains("pages") || mime.contains("hwp") { return .document }
        if mime.contains("spreadsheetml") || mime == "application/vnd.ms-excel" || mime.contains("numbers") { return .spreadsheet }
        if mime == "text/csv" || mime == "text/tab-separated-values" { return .csv }
        if mime.hasPrefix("video/") { return .video }
        if mime.hasPrefix("audio/") { return .audio }
        if mime == "text/markdown" || mime == "text/x-markdown" { return .markdown }
        if mime == "text/html" || mime == "application/xhtml+xml" { return .html }
        if mime == "application/json" || mime == "application/ld+json" || mime == "application/xml" || mime == "text/xml"
            || mime == "application/javascript" || mime == "text/javascript" || mime == "application/x-yaml" || mime == "text/yaml"
            || mime == "application/x-sh" || mime == "text/css" {
            return .code
        }
        if mime == "application/zip" || mime == "application/x-zip-compressed" || mime == "application/gzip"
            || mime == "application/x-tar" || mime == "application/x-7z-compressed" || mime == "application/vnd.rar" {
            return .archive
        }
        if mime.hasPrefix("text/") { return .text }
        return nil
    }

    /// Sniffs file type from a local file on disk (reading 4097 bytes so >4 KB UTF-8 slices trigger multibyte
    /// boundary trimming, plus ZIP central directory inspection for extensionless OOXML > 4 KB).
    public static func detectFromLocalFile(url: URL, fileName: String, contentType: String? = nil) -> ViewerFileKind {
        let initial = detect(fileName: fileName, contentType: contentType)
        let ext = (fileName as NSString).pathExtension.lowercased()
        let needsSniff = initial == .other || (ext == "ts" && contentType == nil)
        guard needsSniff else { return initial }

        let head: Data? = {
            guard let h = try? FileHandle(forReadingFrom: url) else { return nil }
            defer { try? h.close() }
            // Read 4097 bytes so `sniff` knows when the file exceeds 4096 bytes and safely trims split UTF-8 scalars.
            return try? h.read(upToCount: 4097)
        }()
        // Only inspect ZIP central directory for OOXML when filename/MIME did not already classify the file.
        if initial == .other,
           let head, head.count >= 4,
           head[head.startIndex] == 0x50,
           head[head.startIndex + 1] == 0x4B,
           head[head.startIndex + 2] == 0x03,
           head[head.startIndex + 3] == 0x04,
           let entries = try? ZipInspector.list(url: url, maxEntries: 128) {
            let names = Set(entries.map { $0.path.lowercased() })
            if names.contains("[content_types].xml") {
                if names.contains(where: { $0.hasPrefix("ppt/") }) { return .presentation }
                if names.contains(where: { $0.hasPrefix("word/") }) { return .document }
                if names.contains(where: { $0.hasPrefix("xl/") }) { return .spreadsheet }
            }
        }
        return detect(fileName: fileName, contentType: contentType, data: head)
    }

    /// Sniffs common magic bytes (images, PDF, ZIP/OOXML, MP4, MP3, WAV, HTML, JSON, UTF-8 text).
    public static func sniff(data: Data) -> ViewerFileKind? {
        let bytes = Array(data.prefix(64))
        guard bytes.count >= 4 else { return nil }

        // PNG: 89 50 4E 47
        if bytes.starts(with: [0x89, 0x50, 0x4E, 0x47]) { return .image }
        // JPEG: FF D8 FF
        if bytes.starts(with: [0xFF, 0xD8, 0xFF]) { return .image }
        // GIF: GIF87a / GIF89a
        if bytes.starts(with: [0x47, 0x49, 0x46, 0x38]) { return .image }
        // BMP: BM + 4 zero reserved bytes at offset 6..<10 + valid pixel offset >= 14 (avoids misclassifying "BM25..." text)
        if bytes.count >= 14,
           bytes[0] == 0x42, bytes[1] == 0x4D,
           bytes[6] == 0, bytes[7] == 0, bytes[8] == 0, bytes[9] == 0 {
            let pixelOffset = UInt32(bytes[10]) | (UInt32(bytes[11]) << 8) | (UInt32(bytes[12]) << 16) | (UInt32(bytes[13]) << 24)
            if pixelOffset >= 14 && pixelOffset <= 1_048_576 { return .image }
        }
        // RIFF: WEBP or WAVE
        if bytes.count >= 12, bytes.starts(with: [0x52, 0x49, 0x46, 0x46]) {
            let sub = Array(bytes[8..<12])
            if sub == [0x57, 0x45, 0x42, 0x50] { return .image } // WEBP
            if sub == [0x57, 0x41, 0x56, 0x45] { return .audio } // WAVE
            if sub == [0x41, 0x56, 0x49, 0x20] { return .video } // AVI
        }
        // ISO BMFF (ftyp): HEIC/HEIF vs MP4/MOV/M4A
        if bytes.count >= 12, Array(bytes[4..<8]) == [0x66, 0x74, 0x79, 0x70] {
            let brand = String(bytes: bytes[8..<12], encoding: .ascii)?.lowercased() ?? ""
            if ["heic", "heix", "hevc", "mif1", "msf1", "avif"].contains(brand) { return .image }
            if brand == "m4a " { return .audio }
            return .video
        }
        // PDF: %PDF-
        if bytes.starts(with: [0x25, 0x50, 0x44, 0x46, 0x2D]) { return .pdf }
        // UTF-16 BOM check BEFORE MP3 frame sync (0xFF 0xFE is UTF-16 LE BOM, not an MPEG sync header!).
        if (bytes[0] == 0xFF && bytes[1] == 0xFE) || (bytes[0] == 0xFE && bytes[1] == 0xFF) {
            if TextDecoder.decode(data.prefix(4096), wasTruncated: data.count > 4096) != nil {
                return .text
            }
        }
        // MP3: ID3 tag or valid MPEG audio frame sync (11 sync bits, non-reserved version/layer, non-0xF bitrate)
        if bytes.starts(with: [0x49, 0x44, 0x33]) { return .audio }
        if bytes[0] == 0xFF && (bytes[1] & 0xE0) == 0xE0
            && (bytes[1] & 0x18) != 0x08 // version != reserved
            && (bytes[1] & 0x06) != 0x00 // layer != reserved
            && (bytes[2] & 0xF0) != 0xF0 // bitrate != bad
        {
            return .audio
        }
        // FLAC: fLaC
        if bytes.starts(with: [0x66, 0x4C, 0x61, 0x43]) { return .audio }
        // GZIP: 1F 8B
        if bytes.starts(with: [0x1F, 0x8B]) { return .archive }
        // ZIP / OOXML: PK\x03\x04
        if bytes.starts(with: [0x50, 0x4B, 0x03, 0x04]) {
            if let entries = try? ZipInspector.list(data: data, maxEntries: 128) {
                let names = Set(entries.map { $0.path.lowercased() })
                if names.contains(where: { $0.hasPrefix("ppt/") }) { return .presentation }
                if names.contains(where: { $0.hasPrefix("word/") }) { return .document }
                if names.contains(where: { $0.hasPrefix("xl/") }) { return .spreadsheet }
            }
            return .archive
        }

        // UTF-8 text heuristic (no NUL bytes in sample; tolerates multibyte UTF-8 split at prefix boundary)
        let sample = data.prefix(4096)
        let wasSliced = data.count > 4096
        if !sample.contains(0), let text = TextDecoder.decode(sample, wasTruncated: wasSliced) {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            if trimmed.hasPrefix("<!doctype html") || trimmed.hasPrefix("<html") || trimmed.hasPrefix("<svg") { return .html }
            if (trimmed.hasPrefix("{") || trimmed.hasPrefix("[")),
               data.count <= 65_536,
               (try? JSONSerialization.jsonObject(with: data)) != nil {
                return .code
            }
            return .text
        }
        return nil
    }

    /// Friendly short language/format badge for code, JSON, logs, and documents.
    public static func formatBadge(for fileName: String, kind: ViewerFileKind) -> String {
        let base = (fileName as NSString).lastPathComponent
        let ext = (base as NSString).pathExtension.lowercased()
        switch ext {
        case "pptx", "ppt": return "PowerPoint"
        case "key": return "Keynote"
        case "docx", "doc": return "Word"
        case "pages": return "Pages"
        case "hwp", "hwpx": return "한글"
        case "xlsx", "xls": return "Excel"
        case "numbers": return "Numbers"
        case "csv": return "CSV"
        case "tsv": return "TSV"
        case "swift": return "Swift"
        case "ts", "tsx": return "TypeScript"
        case "js", "jsx", "mjs", "cjs": return "JavaScript"
        case "py": return "Python"
        case "go": return "Go"
        case "rs": return "Rust"
        case "json", "jsonl", "ndjson": return "JSON"
        case "yaml", "yml": return "YAML"
        case "toml": return "TOML"
        case "sql": return "SQL"
        case "sh", "zsh", "bash": return "Shell"
        case "log": return "로그"
        case "diff", "patch": return "Diff"
        case "html", "htm": return "HTML"
        case "svg": return "SVG"
        case "md", "markdown": return "Markdown"
        case "zip": return "ZIP"
        default: return kind.koreanLabel
        }
    }

    /// True if the file is an animated image format (GIF / WebP) that benefits from animated playback.
    public static func isAnimatedImage(fileName: String, contentType: String? = nil) -> Bool {
        let ext = (fileName as NSString).pathExtension.lowercased()
        if ext == "gif" || ext == "webp" { return true }
        let ct = contentType?.lowercased() ?? ""
        return ct == "image/gif" || ct == "image/webp"
    }

    /// True if this file is JSON and can be pretty-printed.
    public static func isJSON(fileName: String, contentType: String? = nil) -> Bool {
        let ext = (fileName as NSString).pathExtension.lowercased()
        if ext == "json" { return true }
        return contentType?.lowercased().contains("json") == true
    }
}

/// Where a file's bytes come from.
public enum FileSource: Hashable, Sendable {
    /// Already on local disk (sample files, exported files, cached files).
    case local(URL)
    /// Server-relative (`files/<id>`, `dev/attach/<id>`) or absolute HTTP(S) URL.
    case remote(ref: String)
    /// Mac files route (`POST views/files/open {path}` → downloads returned `url`).
    case macFile(path: String)
    /// In-memory bytes (e.g. SFTP preview or outgoing attachment before send).
    case data(Data)
}

/// Unified descriptor passed to `FileViewer` from anywhere in the app.
public struct FileDescriptor: Identifiable, Hashable, Sendable {
    public var id: String
    public var name: String
    public var contentType: String?
    public var size: Int64?
    public var source: FileSource
    public var kindOverride: ViewerFileKind?
    private let resolvedKind: ViewerFileKind

    public init(
        id: String,
        name: String,
        contentType: String? = nil,
        size: Int64? = nil,
        source: FileSource,
        kindOverride: ViewerFileKind? = nil
    ) {
        self.id = id
        self.name = name
        self.contentType = contentType
        self.size = size
        self.source = source
        self.kindOverride = kindOverride
        if let kindOverride {
            self.resolvedKind = kindOverride
        } else if case .data(let d) = source {
            self.resolvedKind = FileTypeDetector.detect(fileName: name, contentType: contentType, data: d)
        } else {
            self.resolvedKind = FileTypeDetector.detect(fileName: name, contentType: contentType)
        }
    }

    public var kind: ViewerFileKind { kindOverride ?? resolvedKind }

    public var formatBadge: String {
        FileTypeDetector.formatBadge(for: name, kind: kind)
    }

    public var fileExtension: String {
        (name as NSString).pathExtension.lowercased()
    }

    public static func from(attachment: Attachment) -> FileDescriptor {
        FileDescriptor(
            id: "att-\(attachment.id)",
            name: attachment.name,
            contentType: attachment.contentType,
            size: attachment.size.map(Int64.init),
            source: .remote(ref: attachment.url)
        )
    }

    public static func from(imageRef: String, name: String? = nil) -> FileDescriptor {
        let fallbackName: String = {
            if let name, !name.isEmpty { return name }
            if let url = URL(string: imageRef) {
                let comp = url.lastPathComponent
                if !comp.isEmpty, !(comp as NSString).pathExtension.isEmpty { return comp }
            }
            let stripped = imageRef.split(separator: "?").first.map(String.init) ?? imageRef
            let last = (stripped as NSString).lastPathComponent
            if !last.isEmpty, !(last as NSString).pathExtension.isEmpty { return last }
            return "image.jpg"
        }()
        let ext = (fallbackName as NSString).pathExtension.lowercased()
        let contentType = (ext == "jpg" || ext == "jpeg") ? "image/jpeg" : nil
        return FileDescriptor(
            id: "img-\(imageRef)",
            name: fallbackName,
            contentType: contentType,
            source: .remote(ref: imageRef),
            kindOverride: .image
        )
    }

    public static func from(devImage: DevImageRef) -> FileDescriptor {
        let hasName = devImage.name?.isEmpty == false
        let name = hasName ? devImage.name! : "attachment-\(devImage.id).png"
        let contentType = devImage.contentType ?? (hasName ? nil : "image/png")
        let size = devImage.size.map(Int64.init) ?? devImage.localData.map { Int64($0.count) }
        let source: FileSource = {
            if let data = devImage.localData { return .data(data) }
            let trimmed = devImage.url.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.hasPrefix("file://"), let u = URL(string: trimmed), FileManager.default.fileExists(atPath: u.path) {
                return .local(u)
            }
            if trimmed.hasPrefix("/"), FileManager.default.fileExists(atPath: trimmed) {
                return .local(URL(fileURLWithPath: trimmed))
            }
            return .remote(ref: devImage.url)
        }()
        let kindOverride: ViewerFileKind? = {
            if devImage.kind == "image", contentType?.lowercased() != "image/svg+xml" { return .image }
            return nil
        }()
        return FileDescriptor(
            id: "dev-\(devImage.id)",
            name: name,
            contentType: contentType,
            size: size,
            source: source,
            kindOverride: kindOverride
        )
    }

    public static func localFile(url: URL, contentType: String? = nil) -> FileDescriptor {
        let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize).map(Int64.init)
        return FileDescriptor(
            id: "local-\(url.path)",
            name: url.lastPathComponent,
            contentType: contentType,
            size: size,
            source: .local(url)
        )
    }
}

/// One entry inside a ZIP archive (parsed from the ZIP Central Directory).
public struct ZipEntry: Identifiable, Hashable, Sendable {
    public var path: String
    public var compressedSize: UInt64
    public var uncompressedSize: UInt64
    public var isDirectory: Bool
    public var compressionMethod: UInt16
    public var id: String { path }

    public var name: String {
        let trimmed = path.hasSuffix("/") ? String(path.dropLast()) : path
        return (trimmed as NSString).lastPathComponent
    }
}

/// Lightweight, dependency-free ZIP Central Directory reader (supports standard ZIP & OOXML).
public enum ZipInspector {
    public enum InspectionError: Error, Equatable, Sendable {
        case notAZipArchive
        case truncatedArchive
    }

    private static let eocdSignature: UInt32 = 0x0605_4b50
    private static let centralHeaderSignature: UInt32 = 0x0201_4b50
    private static let maxEOCDSearchBytes = 65_557 // 22-byte EOCD + 65,535 max comment

    /// Lists entries from a ZIP file on disk without loading the whole archive into memory.
    public static func list(url: URL, maxEntries: Int = 5_000) throws -> [ZipEntry] {
        let handle = try FileHandle(forReadingFrom: url)
        defer { try? handle.close() }
        let fileSize = try handle.seekToEnd()
        guard fileSize >= 22 else { throw InspectionError.notAZipArchive }

        let tailLength = min(fileSize, UInt64(maxEOCDSearchBytes))
        let tailOffset = fileSize - tailLength
        try handle.seek(toOffset: tailOffset)
        guard let tailData = try handle.read(upToCount: Int(tailLength)) else {
            throw InspectionError.truncatedArchive
        }
        guard let eocd = findEOCD(in: tailData) else { throw InspectionError.notAZipArchive }
        guard eocd.cdSize <= 32 * 1_048_576, UInt64(eocd.cdOffset) + UInt64(eocd.cdSize) <= fileSize else {
            throw InspectionError.truncatedArchive
        }
        if eocd.cdSize == 0 { return [] }

        try handle.seek(toOffset: UInt64(eocd.cdOffset))
        guard let cdData = try handle.read(upToCount: Int(eocd.cdSize)) else {
            throw InspectionError.truncatedArchive
        }
        return parseCentralDirectory(cdData, expectedCount: Int(eocd.entryCount), maxEntries: maxEntries)
    }

    /// Lists entries from in-memory ZIP `Data` (safe for non-zero `startIndex` slices).
    public static func list(data: Data, maxEntries: Int = 5_000) throws -> [ZipEntry] {
        guard data.count >= 22 else { throw InspectionError.notAZipArchive }
        let base = data.startIndex
        let tailOffset = max(0, data.count - maxEOCDSearchBytes)
        let tail = data.subdata(in: (base + tailOffset)..<(base + data.count))
        guard let eocd = findEOCD(in: tail) else { throw InspectionError.notAZipArchive }
        let cdStart = Int(eocd.cdOffset)
        let cdEnd = cdStart + Int(eocd.cdSize)
        guard cdStart >= 0, cdEnd <= data.count, cdStart <= cdEnd else {
            throw InspectionError.truncatedArchive
        }
        let cd = data.subdata(in: (base + cdStart)..<(base + cdEnd))
        return parseCentralDirectory(cd, expectedCount: Int(eocd.entryCount), maxEntries: maxEntries)
    }

    /// Returns the number of slides in a `.pptx` OOXML package (`ppt/slides/slideN.xml`), if readable.
    public static func pptxSlideCount(at url: URL) -> Int? {
        guard let entries = try? list(url: url, maxEntries: 2_000) else { return nil }
        let count = entries.filter { entry in
            let p = entry.path.lowercased()
            return p.hasPrefix("ppt/slides/slide") && p.hasSuffix(".xml") && !p.contains("/_rels/")
        }.count
        return count > 0 ? count : nil
    }

    private struct EOCD {
        var entryCount: UInt16
        var cdSize: UInt32
        var cdOffset: UInt32
    }

    private static func findEOCD(in tail: Data) -> EOCD? {
        guard tail.count >= 22 else { return nil }
        let bytes = Array(tail)
        // Scan backwards from the end for 0x06054b50 with matching comment length.
        for i in stride(from: bytes.count - 22, through: 0, by: -1) {
            if readUInt32LE(bytes, at: i) == eocdSignature {
                let commentLen = Int(readUInt16LE(bytes, at: i + 20))
                if i + 22 + commentLen == bytes.count {
                    return EOCD(
                        entryCount: readUInt16LE(bytes, at: i + 10),
                        cdSize: readUInt32LE(bytes, at: i + 12),
                        cdOffset: readUInt32LE(bytes, at: i + 16)
                    )
                }
            }
        }
        return nil
    }

    private static func parseCentralDirectory(_ data: Data, expectedCount: Int, maxEntries: Int) -> [ZipEntry] {
        let bytes = Array(data)
        var offset = 0
        var entries: [ZipEntry] = []
        let limit = expectedCount > 0 ? min(maxEntries, expectedCount) : maxEntries

        while offset + 46 <= bytes.count && entries.count < limit {
            guard readUInt32LE(bytes, at: offset) == centralHeaderSignature else { break }
            let method = readUInt16LE(bytes, at: offset + 10)
            let compSize = UInt64(readUInt32LE(bytes, at: offset + 20))
            let uncompSize = UInt64(readUInt32LE(bytes, at: offset + 24))
            let nameLen = Int(readUInt16LE(bytes, at: offset + 28))
            let extraLen = Int(readUInt16LE(bytes, at: offset + 30))
            let commentLen = Int(readUInt16LE(bytes, at: offset + 32))
            let nameStart = offset + 46
            let nextOffset = nameStart + nameLen + extraLen + commentLen
            guard nextOffset <= bytes.count else { break }

            let nameSlice = bytes[nameStart..<(nameStart + nameLen)]
            let path = String(bytes: nameSlice, encoding: .utf8)
                ?? String(bytes: nameSlice, encoding: .isoLatin1)
                ?? ""
            if !path.isEmpty {
                entries.append(ZipEntry(
                    path: path,
                    compressedSize: compSize,
                    uncompressedSize: uncompSize,
                    isDirectory: path.hasSuffix("/"),
                    compressionMethod: method
                ))
            }
            offset = nextOffset
        }
        return entries
    }

    private static func readUInt16LE(_ b: [UInt8], at i: Int) -> UInt16 {
        UInt16(b[i]) | (UInt16(b[i + 1]) << 8)
    }

    private static func readUInt32LE(_ b: [UInt8], at i: Int) -> UInt32 {
        UInt32(b[i]) | (UInt32(b[i + 1]) << 8) | (UInt32(b[i + 2]) << 16) | (UInt32(b[i + 3]) << 24)
    }
}

/// Shared HTML/SVG sandbox rules (WebKit `WKContentRuleList` JSON without `|` alternation + CSP injection).
public enum HTMLSandboxPolicy {
    /// WebKit `WKContentRuleList` rejects `|` alternation in `url-filter`, so each blocked scheme is a separate rule.
    public static let blockSubresourcesRuleJSON = """
    [
      { "trigger": { "url-filter": "^http://.*" }, "action": { "type": "block" } },
      { "trigger": { "url-filter": "^https://.*" }, "action": { "type": "block" } },
      { "trigger": { "url-filter": "^ws://.*" }, "action": { "type": "block" } },
      { "trigger": { "url-filter": "^wss://.*" }, "action": { "type": "block" } },
      { "trigger": { "url-filter": "^ftp://.*" }, "action": { "type": "block" } },
      { "trigger": { "url-filter": "^file://.*" }, "action": { "type": "block" } }
    ]
    """

    public static let cspMetaTag = #"<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:;">"#

    /// Injects a strict CSP `<meta>` tag after `<head>` (skipping HTML comments and never matching `<header>`).
    public static func injectCSP(into html: String) -> String {
        let commentRanges: [Range<String.Index>] = {
            guard let regex = try? NSRegularExpression(pattern: "<!--[\\s\\S]*?-->") else { return [] }
            let ns = NSRange(html.startIndex..<html.endIndex, in: html)
            return regex.matches(in: html, range: ns).compactMap { Range($0.range, in: html) }
        }()
        if let headRegex = try? NSRegularExpression(pattern: #"<head(?:\s[^>]*)?>"#, options: .caseInsensitive) {
            let ns = NSRange(html.startIndex..<html.endIndex, in: html)
            for match in headRegex.matches(in: html, range: ns) {
                guard let range = Range(match.range, in: html) else { continue }
                let insideComment = commentRanges.contains { $0.lowerBound <= range.lowerBound && range.upperBound <= $0.upperBound }
                if !insideComment {
                    var out = html
                    out.insert(contentsOf: cspMetaTag, at: range.upperBound)
                    return out
                }
            }
        }
        return cspMetaTag + html
    }
}

/// Safe text decoder for truncated UTF-8 slices (e.g., 4 KB sniff or 3 MB preview boundary splitting a 3-byte
/// Hangul character), BOM-tagged UTF-16 files, and Korean CP949/EUC-KR files (e.g. Excel-exported CSVs).
public enum TextDecoder {
    private static let cp949Encoding = String.Encoding(
        rawValue: CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.dosKorean.rawValue))
    )

    public static func decode(_ data: Data, wasTruncated: Bool = false) -> String? {
        if data.isEmpty { return "" }
        // Only interpret as UTF-16 when an explicit UTF-16 BOM is present; avoids mis-decoding truncated UTF-8 as garbled UTF-16.
        if data.count >= 2 {
            let b0 = data[data.startIndex]
            let b1 = data[data.index(after: data.startIndex)]
            if (b0 == 0xFE && b1 == 0xFF) || (b0 == 0xFF && b1 == 0xFE) {
                let evenSlice = data.count.isMultiple(of: 2) ? data : data.dropLast()
                if let s = String(data: evenSlice, encoding: .utf16) { return s }
            }
        }
        if let s = String(data: data, encoding: .utf8) { return stripUTF8BOM(s) }
        if wasTruncated {
            // Trim 1..3 trailing bytes of a split multibyte UTF-8 scalar.
            let maxDrop = min(3, data.count)
            for drop in 1...maxDrop {
                if let s = String(data: data.dropLast(drop), encoding: .utf8) {
                    return stripUTF8BOM(s)
                }
            }
        }
        // Fallback to CP949 (Windows Korean / Excel CSV) if there are no NUL bytes (not binary).
        if !data.contains(0) {
            if let s = String(data: data, encoding: cp949Encoding) { return s }
            if wasTruncated && data.count > 1, let s = String(data: data.dropLast(1), encoding: cp949Encoding) {
                return s
            }
        }
        return nil
    }

    private static func stripUTF8BOM(_ s: String) -> String {
        s.hasPrefix("\u{FEFF}") ? String(s.dropFirst()) : s
    }
}

/// RFC-4180 CSV / TSV parser for tabular preview inside `FileViewer`.
public enum CSVParser {
    public static func parse(_ text: String, delimiter: Character? = nil, maxRows: Int = 500, maxColumns: Int = 50) -> [[String]] {
        let sep = delimiter ?? detectDelimiter(text)
        var rows: [[String]] = []
        var row: [String] = []
        var field = ""
        var inQuotes = false
        var idx = text.startIndex
        let end = text.endIndex

        while idx < end {
            let c = text[idx]
            let next = text.index(after: idx)
            if inQuotes {
                if c == "\"" {
                    if next < end && text[next] == "\"" {
                        field.append("\"")
                        idx = text.index(after: next)
                        continue
                    }
                    inQuotes = false
                } else {
                    field.append(c)
                }
            } else {
                if c == "\"" && field.isEmpty {
                    inQuotes = true
                } else if c == sep {
                    if row.count < maxColumns { row.append(field) }
                    field = ""
                } else if c == "\r\n" || c == "\r" || c == "\n" {
                    // Swift treats "\r\n" as a single grapheme cluster Character, so check it explicitly.
                    if c == "\r" && next < end && text[next] == "\n" {
                        idx = text.index(after: next)
                    } else {
                        idx = next
                    }
                    if row.count < maxColumns { row.append(field) }
                    if !(row.count == 1 && row[0].isEmpty) {
                        rows.append(row)
                        if rows.count >= maxRows { return rows }
                    }
                    row = []
                    field = ""
                    continue
                } else {
                    field.append(c)
                }
            }
            idx = next
        }
        if !field.isEmpty || !row.isEmpty {
            if row.count < maxColumns { row.append(field) }
            if !(row.count == 1 && row[0].isEmpty) { rows.append(row) }
        }
        return rows
    }

    public static func detectDelimiter(_ text: String) -> Character {
        let firstLine = text.prefix(2048).split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
        let tabs = firstLine.filter { $0 == "\t" }.count
        let commas = firstLine.filter { $0 == "," }.count
        return tabs > commas && tabs > 0 ? "\t" : ","
    }
}

/// Pure policy governing automatic background thumbnail prefetching for remote attachment cards.
public enum FileThumbnailPolicy {
    /// Only auto-prefetch small remote attachments (<= 2 MB) on unmetered, unconstrained networks.
    public static let autoPrefetchMaxBytes: Int64 = 2 * 1_048_576

    public static func shouldAutoPrefetch(
        kind: ViewerFileKind,
        size: Int64?,
        isExpensiveNetwork: Bool,
        isConstrainedNetwork: Bool
    ) -> Bool {
        guard !isExpensiveNetwork && !isConstrainedNetwork else { return false }
        guard kind == .pdf || kind == .presentation || kind == .document || kind == .spreadsheet || kind == .image else {
            return false
        }
        guard let size, size > 0, size <= autoPrefetchMaxBytes else { return false }
        return true
    }
}

/// Pure classification of an SFTP fetch result so truncation and 150 MB cap logic is unit-testable.
public enum SFTPFetchDecision {
    public enum Outcome: Equatable, Sendable {
        case complete
        case truncatedRetryable
        case exceededMaxLimit
    }

    public static func evaluate(
        receivedBytes: Int,
        reportedTotal: UInt64?,
        fetchLimit: Int,
        maxAllowedLimit: Int
    ) -> Outcome {
        let exceedsMax = reportedTotal != nil && reportedTotal! > UInt64(maxAllowedLimit)
        let truncated = exceedsMax
            || (reportedTotal != nil && reportedTotal! > UInt64(receivedBytes))
            || (reportedTotal == nil && receivedBytes >= fetchLimit)
        guard truncated else { return .complete }
        if exceedsMax || fetchLimit >= maxAllowedLimit {
            return .exceededMaxLimit
        }
        return .truncatedRetryable
    }
}
