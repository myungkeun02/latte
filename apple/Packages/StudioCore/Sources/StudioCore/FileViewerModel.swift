import Foundation

/// Universal file category used by `FileViewer` to pick the best native renderer and chrome.
public enum ViewerFileKind: String, Codable, Hashable, Sendable, CaseIterable {
    case image, pdf, presentation, document, spreadsheet, csv, video, audio, markdown, html, code, text, archive, other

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

    public var prefersQuickLook: Bool { [.presentation, .document, .spreadsheet, .other].contains(self) }
    public var supportsThumbnail: Bool { [.image, .pdf, .presentation, .document, .spreadsheet, .video].contains(self) }
    public var isTextLike: Bool { [.markdown, .html, .code, .text, .csv].contains(self) }
    public var isMedia: Bool { self == .video || self == .audio }
}

public enum FileTypeDetector {
    public static let imageExtensions: Set<String> = ["png", "jpg", "jpeg", "heic", "heif", "gif", "webp", "tiff", "tif", "bmp", "ico", "avif"]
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

    private static let extensionTable: [(Set<String>, ViewerFileKind)] = [
        (imageExtensions, .image), (presentationExtensions, .presentation), (documentExtensions, .document),
        (spreadsheetExtensions, .spreadsheet), (csvExtensions, .csv), (videoExtensions, .video),
        (audioExtensions, .audio), (markdownExtensions, .markdown), (htmlExtensions, .html),
        (codeExtensions, .code), (textExtensions, .text), (archiveExtensions, .archive),
    ]
    private static let extensionlessCodeNames: Set<String> = [
        "makefile", "dockerfile", "podfile", "gemfile", "procfile", "brewfile", "fastfile", "cartfile", "vagrantfile", "jenkinsfile",
    ]
    private static let extensionlessTextNames: Set<String> = ["readme", "license", "licence", "changelog", "authors", "notice", "todo", "copying"]
    private static let dotCodeNames: Set<String> = [
        ".gitignore", ".gitattributes", ".env", ".env.local", ".env.example", ".editorconfig",
        ".prettierrc", ".eslintrc", ".npmrc", ".zshrc", ".bashrc", ".profile", ".dockerignore",
    ]
    private static let badgeByExt: [String: String] = [
        "pptx": "PowerPoint", "ppt": "PowerPoint", "key": "Keynote", "docx": "Word", "doc": "Word", "pages": "Pages",
        "hwp": "한글", "hwpx": "한글", "xlsx": "Excel", "xls": "Excel", "numbers": "Numbers", "csv": "CSV", "tsv": "TSV",
        "swift": "Swift", "ts": "TypeScript", "tsx": "TypeScript", "js": "JavaScript", "jsx": "JavaScript", "mjs": "JavaScript", "cjs": "JavaScript",
        "py": "Python", "go": "Go", "rs": "Rust", "json": "JSON", "jsonl": "JSON", "ndjson": "JSON", "yaml": "YAML", "yml": "YAML",
        "toml": "TOML", "sql": "SQL", "sh": "Shell", "zsh": "Shell", "bash": "Shell", "log": "로그", "diff": "Diff", "patch": "Diff",
        "html": "HTML", "htm": "HTML", "svg": "SVG", "md": "Markdown", "markdown": "Markdown", "zip": "ZIP",
    ]

    public static func detect(fileName: String, contentType: String? = nil, data: Data? = nil) -> ViewerFileKind {
        let base = (fileName as NSString).lastPathComponent.trimmed
        let lower = base.lowercased(), ext = (base as NSString).pathExtension.lowercased()
        if ext == "ts" {
            if contentType?.lowercased().hasPrefix("video/") == true { return .video }
            if let data, data.count >= 189, data[data.startIndex] == 0x47, data[data.startIndex + 188] == 0x47 { return .video }
            return .code
        }
        if !ext.isEmpty, let byExt = detectByExtension(ext) { return byExt }
        if dotCodeNames.contains(lower) || extensionlessCodeNames.contains(lower) { return .code }
        if extensionlessTextNames.contains(lower) { return .text }
        if let ct = contentType?.lowercased(), let byMime = detectByMIME(ct) { return byMime }
        if let data, !data.isEmpty, let byMagic = sniff(data: data) { return byMagic }
        return .other
    }

    public static func detectByExtension(_ ext: String) -> ViewerFileKind? {
        let e = ext.lowercased()
        if e == "pdf" { return .pdf }
        if e == "ts" { return .code }
        return extensionTable.first { $0.0.contains(e) }?.1
    }

    public static func detectByMIME(_ rawMime: String) -> ViewerFileKind? {
        let mime = rawMime.split(separator: ";").first.map { String($0).trimmingCharacters(in: .whitespaces).lowercased() } ?? ""
        guard !mime.isEmpty, mime != "application/octet-stream", mime != "binary/octet-stream" else { return nil }
        if mime == "image/svg+xml" { return .html }
        if mime.hasPrefix("image/") { return .image }
        if mime == "application/pdf" { return .pdf }
        if mime.contains("presentationml") || mime == "application/vnd.ms-powerpoint" || mime.contains("keynote") { return .presentation }
        if mime.contains("wordprocessingml") || ["application/msword", "application/rtf", "text/rtf"].contains(mime) || mime.contains("pages") || mime.contains("hwp") { return .document }
        if mime.contains("spreadsheetml") || mime == "application/vnd.ms-excel" || mime.contains("numbers") { return .spreadsheet }
        if mime == "text/csv" || mime == "text/tab-separated-values" { return .csv }
        if mime.hasPrefix("video/") { return .video }
        if mime.hasPrefix("audio/") { return .audio }
        if mime == "text/markdown" || mime == "text/x-markdown" { return .markdown }
        if mime == "text/html" || mime == "application/xhtml+xml" { return .html }
        if ["application/json", "application/ld+json", "application/xml", "text/xml", "application/javascript",
            "text/javascript", "application/x-yaml", "text/yaml", "application/x-sh", "text/css"].contains(mime) { return .code }
        if ["application/zip", "application/x-zip-compressed", "application/gzip",
            "application/x-tar", "application/x-7z-compressed", "application/vnd.rar"].contains(mime) { return .archive }
        return mime.hasPrefix("text/") ? .text : nil
    }

    private static func ooxmlKind(from entries: [ZipEntry], requireContentTypes: Bool) -> ViewerFileKind? {
        let names = Set(entries.map { $0.path.lowercased() })
        if requireContentTypes && !names.contains("[content_types].xml") { return nil }
        if names.contains(where: { $0.hasPrefix("ppt/") }) { return .presentation }
        if names.contains(where: { $0.hasPrefix("word/") }) { return .document }
        if names.contains(where: { $0.hasPrefix("xl/") }) { return .spreadsheet }
        return nil
    }

    public static func detectFromLocalFile(url: URL, fileName: String, contentType: String? = nil) -> ViewerFileKind {
        let initial = detect(fileName: fileName, contentType: contentType)
        guard initial == .other || ((fileName as NSString).pathExtension.lowercased() == "ts" && contentType == nil) else { return initial }
        let head: Data? = {
            guard let h = try? FileHandle(forReadingFrom: url) else { return nil }
            defer { try? h.close() }
            return try? h.read(upToCount: 4097)
        }()
        if initial == .other, let head, head.prefix(4).elementsEqual([0x50, 0x4B, 0x03, 0x04]),
           let entries = try? ZipInspector.list(url: url, maxEntries: 128),
           let kind = ooxmlKind(from: entries, requireContentTypes: true) { return kind }
        return detect(fileName: fileName, contentType: contentType, data: head)
    }

    public static func sniff(data: Data) -> ViewerFileKind? {
        let b = Array(data.prefix(64))
        guard b.count >= 4 else { return nil }
        if b.starts(with: [0x89, 0x50, 0x4E, 0x47]) || b.starts(with: [0xFF, 0xD8, 0xFF]) || b.starts(with: [0x47, 0x49, 0x46, 0x38]) { return .image }
        if b.count >= 14, b[0] == 0x42, b[1] == 0x4D, b[6..<10].allSatisfy({ $0 == 0 }) {
            let off = UInt32(b[10]) | (UInt32(b[11]) << 8) | (UInt32(b[12]) << 16) | (UInt32(b[13]) << 24)
            if (14...1_048_576).contains(off) { return .image }
        }
        if b.count >= 12, b.starts(with: [0x52, 0x49, 0x46, 0x46]) {
            switch Array(b[8..<12]) {
            case [0x57, 0x45, 0x42, 0x50]: return .image
            case [0x57, 0x41, 0x56, 0x45]: return .audio
            case [0x41, 0x56, 0x49, 0x20]: return .video
            default: break
            }
        }
        if b.count >= 12, Array(b[4..<8]) == [0x66, 0x74, 0x79, 0x70] {
            let brand = String(bytes: b[8..<12], encoding: .ascii)?.lowercased() ?? ""
            if ["heic", "heix", "hevc", "mif1", "msf1", "avif"].contains(brand) { return .image }
            return brand == "m4a " ? .audio : .video
        }
        if b.starts(with: [0x25, 0x50, 0x44, 0x46, 0x2D]) { return .pdf }
        if (b[0] == 0xFF && b[1] == 0xFE) || (b[0] == 0xFE && b[1] == 0xFF),
           TextDecoder.decode(data.prefix(4096), wasTruncated: data.count > 4096) != nil { return .text }
        if b.starts(with: [0x49, 0x44, 0x33]) || b.starts(with: [0x66, 0x4C, 0x61, 0x43])
            || (b[0] == 0xFF && (b[1] & 0xE0) == 0xE0 && (b[1] & 0x18) != 0x08 && (b[1] & 0x06) != 0x00 && (b[2] & 0xF0) != 0xF0) { return .audio }
        if b.starts(with: [0x1F, 0x8B]) { return .archive }
        if b.starts(with: [0x50, 0x4B, 0x03, 0x04]) {
            if let entries = try? ZipInspector.list(data: data, maxEntries: 128), let k = ooxmlKind(from: entries, requireContentTypes: false) { return k }
            return .archive
        }
        let sample = data.prefix(4096)
        if !sample.contains(0), let text = TextDecoder.decode(sample, wasTruncated: data.count > 4096) {
            let trimmed = text.trimmed.lowercased()
            if trimmed.hasPrefix("<!doctype html") || trimmed.hasPrefix("<html") || trimmed.hasPrefix("<svg") { return .html }
            if (trimmed.hasPrefix("{") || trimmed.hasPrefix("[")), data.count <= 65_536, (try? JSONSerialization.jsonObject(with: data)) != nil { return .code }
            return .text
        }
        return nil
    }

    public static func formatBadge(for fileName: String, kind: ViewerFileKind) -> String {
        badgeByExt[((fileName as NSString).lastPathComponent as NSString).pathExtension.lowercased()] ?? kind.koreanLabel
    }

    public static func isAnimatedImage(fileName: String, contentType: String? = nil) -> Bool {
        let ext = (fileName as NSString).pathExtension.lowercased(), ct = contentType?.lowercased() ?? ""
        return ext == "gif" || ext == "webp" || ct == "image/gif" || ct == "image/webp"
    }

    public static func isJSON(fileName: String, contentType: String? = nil) -> Bool {
        (fileName as NSString).pathExtension.lowercased() == "json" || contentType?.lowercased().contains("json") == true
    }
}

public enum FileSource: Hashable, Sendable {
    case local(URL), remote(ref: String), macFile(path: String), data(Data)
}

public struct FileDescriptor: Identifiable, Hashable, Sendable {
    public var id: String; public var name: String; public var contentType: String?
    public var size: Int64?; public var source: FileSource; public var kindOverride: ViewerFileKind?
    private let resolvedKind: ViewerFileKind

    public init(id: String, name: String, contentType: String? = nil, size: Int64? = nil, source: FileSource, kindOverride: ViewerFileKind? = nil) {
        self.id = id; self.name = name; self.contentType = contentType; self.size = size; self.source = source; self.kindOverride = kindOverride
        if let kindOverride { self.resolvedKind = kindOverride }
        else if case .data(let d) = source { self.resolvedKind = FileTypeDetector.detect(fileName: name, contentType: contentType, data: d) }
        else { self.resolvedKind = FileTypeDetector.detect(fileName: name, contentType: contentType) }
    }

    public var kind: ViewerFileKind { kindOverride ?? resolvedKind }
    public var formatBadge: String { FileTypeDetector.formatBadge(for: name, kind: kind) }
    public var fileExtension: String { (name as NSString).pathExtension.lowercased() }

    public static func from(attachment: Attachment) -> FileDescriptor {
        FileDescriptor(id: "att-\(attachment.id)", name: attachment.name, contentType: attachment.contentType, size: attachment.size.map(Int64.init), source: .remote(ref: attachment.url))
    }

    public static func from(imageRef: String, name: String? = nil) -> FileDescriptor {
        let fallbackName: String = {
            if let name, !name.isEmpty { return name }
            for cand in [URL(string: imageRef)?.lastPathComponent, (String(imageRef.split(separator: "?").first ?? Substring(imageRef)) as NSString).lastPathComponent] {
                if let c = cand, !c.isEmpty, !(c as NSString).pathExtension.isEmpty { return c }
            }
            return "image.jpg"
        }()
        let ext = (fallbackName as NSString).pathExtension.lowercased()
        return FileDescriptor(id: "img-\(imageRef)", name: fallbackName, contentType: (ext == "jpg" || ext == "jpeg") ? "image/jpeg" : nil, source: .remote(ref: imageRef), kindOverride: .image)
    }

    public static func from(devImage: DevImageRef) -> FileDescriptor {
        let hasName = devImage.name?.isEmpty == false
        let name = hasName ? devImage.name! : "attachment-\(devImage.id).png"
        let ct = devImage.contentType ?? (hasName ? nil : "image/png")
        let size = devImage.size.map(Int64.init) ?? devImage.localData.map { Int64($0.count) }
        let source: FileSource = {
            if let data = devImage.localData { return .data(data) }
            let t = devImage.url.trimmed
            if t.hasPrefix("file://"), let u = URL(string: t), FileManager.default.fileExists(atPath: u.path) { return .local(u) }
            if t.hasPrefix("/"), FileManager.default.fileExists(atPath: t) { return .local(URL(fileURLWithPath: t)) }
            return .remote(ref: devImage.url)
        }()
        return FileDescriptor(id: "dev-\(devImage.id)", name: name, contentType: ct, size: size, source: source,
                              kindOverride: (devImage.kind == "image" && ct?.lowercased() != "image/svg+xml") ? .image : nil)
    }

    public static func localFile(url: URL, contentType: String? = nil) -> FileDescriptor {
        FileDescriptor(id: "local-\(url.path)", name: url.lastPathComponent, contentType: contentType,
                       size: (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize).map(Int64.init), source: .local(url))
    }
}

public struct ZipEntry: Identifiable, Hashable, Sendable {
    public var path: String; public var compressedSize: UInt64; public var uncompressedSize: UInt64
    public var isDirectory: Bool; public var compressionMethod: UInt16
    public var id: String { path }
    public var name: String { ((path.hasSuffix("/") ? String(path.dropLast()) : path) as NSString).lastPathComponent }
}

public enum ZipInspector {
    public enum InspectionError: Error, Equatable, Sendable { case notAZipArchive, truncatedArchive }
    private static let eocdSig: UInt32 = 0x0605_4b50, cdSig: UInt32 = 0x0201_4b50, maxEOCDBytes = 65_557

    public static func list(url: URL, maxEntries: Int = 5_000) throws -> [ZipEntry] {
        let h = try FileHandle(forReadingFrom: url); defer { try? h.close() }
        let fileSize = try h.seekToEnd()
        guard fileSize >= 22 else { throw InspectionError.notAZipArchive }
        let tailLen = min(fileSize, UInt64(maxEOCDBytes))
        try h.seek(toOffset: fileSize - tailLen)
        guard let tail = try h.read(upToCount: Int(tailLen)) else { throw InspectionError.truncatedArchive }
        guard let eocd = findEOCD(in: tail) else { throw InspectionError.notAZipArchive }
        guard eocd.cdSize <= 32 * 1_048_576, UInt64(eocd.cdOffset) + UInt64(eocd.cdSize) <= fileSize else { throw InspectionError.truncatedArchive }
        if eocd.cdSize == 0 { return [] }
        try h.seek(toOffset: UInt64(eocd.cdOffset))
        guard let cd = try h.read(upToCount: Int(eocd.cdSize)) else { throw InspectionError.truncatedArchive }
        return parseCentralDirectory(cd, expectedCount: Int(eocd.entryCount), maxEntries: maxEntries)
    }

    public static func list(data: Data, maxEntries: Int = 5_000) throws -> [ZipEntry] {
        guard data.count >= 22 else { throw InspectionError.notAZipArchive }
        let base = data.startIndex, tailOffset = max(0, data.count - maxEOCDBytes)
        guard let eocd = findEOCD(in: data.subdata(in: (base + tailOffset)..<(base + data.count))) else { throw InspectionError.notAZipArchive }
        let cdStart = Int(eocd.cdOffset), cdEnd = cdStart + Int(eocd.cdSize)
        guard cdStart >= 0, cdEnd <= data.count, cdStart <= cdEnd else { throw InspectionError.truncatedArchive }
        return parseCentralDirectory(data.subdata(in: (base + cdStart)..<(base + cdEnd)), expectedCount: Int(eocd.entryCount), maxEntries: maxEntries)
    }

    public static func pptxSlideCount(at url: URL) -> Int? {
        guard let entries = try? list(url: url, maxEntries: 2_000) else { return nil }
        let n = entries.filter { let p = $0.path.lowercased(); return p.hasPrefix("ppt/slides/slide") && p.hasSuffix(".xml") && !p.contains("/_rels/") }.count
        return n > 0 ? n : nil
    }

    private static func findEOCD(in tail: Data) -> (entryCount: UInt16, cdSize: UInt32, cdOffset: UInt32)? {
        guard tail.count >= 22 else { return nil }
        let b = Array(tail)
        for i in stride(from: b.count - 22, through: 0, by: -1) where u32(b, i) == eocdSig && i + 22 + Int(u16(b, i + 20)) == b.count {
            return (u16(b, i + 10), u32(b, i + 12), u32(b, i + 16))
        }
        return nil
    }

    private static func parseCentralDirectory(_ data: Data, expectedCount: Int, maxEntries: Int) -> [ZipEntry] {
        let b = Array(data), limit = expectedCount > 0 ? min(maxEntries, expectedCount) : maxEntries
        var off = 0, entries: [ZipEntry] = []
        while off + 46 <= b.count && entries.count < limit {
            guard u32(b, off) == cdSig else { break }
            let nameLen = Int(u16(b, off + 28)), nameStart = off + 46
            let nextOff = nameStart + nameLen + Int(u16(b, off + 30)) + Int(u16(b, off + 32))
            guard nextOff <= b.count else { break }
            let slice = b[nameStart..<(nameStart + nameLen)]
            let path = String(bytes: slice, encoding: .utf8) ?? String(bytes: slice, encoding: .isoLatin1) ?? ""
            if !path.isEmpty {
                entries.append(ZipEntry(path: path, compressedSize: UInt64(u32(b, off + 20)), uncompressedSize: UInt64(u32(b, off + 24)),
                                        isDirectory: path.hasSuffix("/"), compressionMethod: u16(b, off + 10)))
            }
            off = nextOff
        }
        return entries
    }

    private static func u16(_ b: [UInt8], _ i: Int) -> UInt16 { UInt16(b[i]) | (UInt16(b[i + 1]) << 8) }
    private static func u32(_ b: [UInt8], _ i: Int) -> UInt32 { UInt32(b[i]) | (UInt32(b[i + 1]) << 8) | (UInt32(b[i + 2]) << 16) | (UInt32(b[i + 3]) << 24) }
}

public enum HTMLSandboxPolicy {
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

    public static func injectCSP(into html: String) -> String {
        let ns = NSRange(html.startIndex..<html.endIndex, in: html)
        let comments = (try? NSRegularExpression(pattern: "<!--[\\s\\S]*?-->"))?.matches(in: html, range: ns).compactMap { Range($0.range, in: html) } ?? []
        if let headRegex = try? NSRegularExpression(pattern: #"<head(?:\s[^>]*)?>"#, options: .caseInsensitive) {
            for m in headRegex.matches(in: html, range: ns) {
                guard let r = Range(m.range, in: html), !comments.contains(where: { $0.lowerBound <= r.lowerBound && r.upperBound <= $0.upperBound }) else { continue }
                var out = html; out.insert(contentsOf: cspMetaTag, at: r.upperBound); return out
            }
        }
        return cspMetaTag + html
    }
}

public enum TextDecoder {
    private static let cp949Encoding = String.Encoding(rawValue: CFStringConvertEncodingToNSStringEncoding(CFStringEncoding(CFStringEncodings.dosKorean.rawValue)))

    public static func decode(_ data: Data, wasTruncated: Bool = false) -> String? {
        if data.isEmpty { return "" }
        if data.count >= 2 {
            let b0 = data[data.startIndex], b1 = data[data.index(after: data.startIndex)]
            if (b0 == 0xFE && b1 == 0xFF) || (b0 == 0xFF && b1 == 0xFE),
               let s = String(data: data.count.isMultiple(of: 2) ? data : data.dropLast(), encoding: .utf16) { return s }
        }
        if let s = String(data: data, encoding: .utf8) { return s.hasPrefix("\u{FEFF}") ? String(s.dropFirst()) : s }
        if wasTruncated {
            for drop in 1...min(3, data.count) {
                if let s = String(data: data.dropLast(drop), encoding: .utf8) { return s.hasPrefix("\u{FEFF}") ? String(s.dropFirst()) : s }
            }
        }
        if !data.contains(0) {
            if let s = String(data: data, encoding: cp949Encoding) { return s }
            if wasTruncated && data.count > 1, let s = String(data: data.dropLast(1), encoding: cp949Encoding) { return s }
        }
        return nil
    }
}

public enum CSVParser {
    public static func parse(_ text: String, delimiter: Character? = nil, maxRows: Int = 500, maxColumns: Int = 50) -> [[String]] {
        let sep = delimiter ?? detectDelimiter(text)
        var rows: [[String]] = [], row: [String] = [], field = "", inQuotes = false, idx = text.startIndex
        let end = text.endIndex
        func commitRow() -> Bool {
            if row.count < maxColumns { row.append(field) }
            if !(row.count == 1 && row[0].isEmpty) { rows.append(row); if rows.count >= maxRows { return true } }
            row = []; field = ""; return false
        }
        while idx < end {
            let c = text[idx], next = text.index(after: idx)
            if inQuotes {
                if c == "\"" {
                    if next < end && text[next] == "\"" { field.append("\""); idx = text.index(after: next); continue }
                    inQuotes = false
                } else { field.append(c) }
            } else if c == "\"" && field.isEmpty { inQuotes = true }
            else if c == sep { if row.count < maxColumns { row.append(field) }; field = "" }
            else if c == "\r\n" || c == "\r" || c == "\n" {
                idx = (c == "\r" && next < end && text[next] == "\n") ? text.index(after: next) : next
                if commitRow() { return rows }
                continue
            } else { field.append(c) }
            idx = next
        }
        if !field.isEmpty || !row.isEmpty { _ = commitRow() }
        return rows
    }

    public static func detectDelimiter(_ text: String) -> Character {
        let first = text.prefix(2048).split(whereSeparator: \.isNewline).first ?? ""
        let tabs = first.filter { $0 == "\t" }.count
        return tabs > first.filter({ $0 == "," }).count && tabs > 0 ? "\t" : ","
    }
}

public enum FileThumbnailPolicy {
    public static let autoPrefetchMaxBytes: Int64 = 2 * 1_048_576
    public static func shouldAutoPrefetch(kind: ViewerFileKind, size: Int64?, isExpensiveNetwork: Bool, isConstrainedNetwork: Bool) -> Bool {
        guard !isExpensiveNetwork && !isConstrainedNetwork,
              [.pdf, .presentation, .document, .spreadsheet, .image].contains(kind),
              let size, size > 0, size <= autoPrefetchMaxBytes else { return false }
        return true
    }
}
