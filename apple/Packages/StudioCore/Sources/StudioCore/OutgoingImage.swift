import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Prepares picked, pasted, or dropped images for upload: keeps PNG / GIF / WebP / JPEG bytes intact when within
/// the 12 MB upload limit and free of GPS metadata, strips EXIF/XMP location without re-encoding when possible,
/// and converts unsupported formats (HEIC, TIFF, BMP...) or oversized images to JPEG on a white background.
public enum OutgoingImage {
    public static let maxUploadBytes = 12_000_000
    /// Picked or pasted images may be larger than the upload limit before re-encoding.
    public static let maxInputBytes = 50_000_000

    public enum Format: Equatable, Sendable {
        case png, gif, webp, jpeg, other

        public var mime: String {
            switch self {
            case .png: "image/png"
            case .gif: "image/gif"
            case .webp: "image/webp"
            case .jpeg, .other: "image/jpeg"
            }
        }

        public var ext: String {
            switch self {
            case .png: "png"
            case .gif: "gif"
            case .webp: "webp"
            case .jpeg, .other: "jpg"
            }
        }
    }

    /// Sniffs the image format from magic bytes rather than trusting filenames or pasteboard UTIs.
    public static func sniff(_ data: Data) -> Format {
        let b = [UInt8](data.prefix(12))
        if b.starts(with: [0x89, 0x50, 0x4E, 0x47]), b.count >= 8 { return .png }
        if b.starts(with: Array("GIF8".utf8)), b.count >= 6 { return .gif }
        if b.starts(with: Array("RIFF".utf8)), b.count >= 12, b[8...].elementsEqual(Array("WEBP".utf8)) { return .webp }
        if b.starts(with: [0xFF, 0xD8, 0xFF]) { return .jpeg }
        return .other
    }

    /// True when the image carries a GPS location in EXIF or XMP metadata.
    public static func hasLocation(_ data: Data) -> Bool {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil) else { return false }
        if let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
           props[kCGImagePropertyGPSDictionary] != nil { return true }
        guard let metadata = CGImageSourceCopyMetadataAtIndex(src, 0, nil) else { return false }
        return CGImageMetadataCopyTagWithPath(metadata, nil, "exif:GPSLatitude" as CFString) != nil
    }

    /// Returns upload-ready bytes and format, or `nil` when unreadable or impossible to fit within the limit
    /// without destroying format semantics (e.g. an animated GIF exceeding 12 MB).
    public static func prepare(_ data: Data) -> (data: Data, format: Format)? {
        guard !data.isEmpty, data.count <= maxInputBytes else { return nil }
        let format = sniff(data)
        if format != .other, data.count <= maxUploadBytes {
            if !hasLocation(data) { return (data, format) }
            if let clean = removingLocation(data, format: format), clean.count <= maxUploadBytes { return (clean, format) }
        }
        if format == .gif { return nil }
        return jpeg(data).map { ($0, .jpeg) }
    }

    /// True for a file `prepare` could not handle (SVG, icon, etc.) that is safe to send unchanged: within limit and GPS-free.
    public static func maySendUnchanged(_ data: Data) -> Bool {
        !data.isEmpty && data.count <= maxUploadBytes && !hasLocation(data)
    }

    /// Strips GPS location without re-encoding pixels when possible; returns `nil` if re-encoding is needed.
    private static func removingLocation(_ data: Data, format: Format) -> Data? {
        let clean: Data? = switch format {
        case .webp: removingWebPMetadata(data)
        case .png: removingPNGMetadata(data)
        default: copyWithoutGPS(data)
        }
        // If stripping metadata also dropped orientation, fall back to re-encoding to keep the image upright.
        guard let clean, !hasLocation(clean), orientation(clean) == orientation(data) else { return nil }
        return clean
    }

    private static func orientation(_ data: Data) -> Int {
        guard let src = CGImageSourceCreateWithData(data as CFData, nil),
              let props = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any] else { return 1 }
        return props[kCGImagePropertyOrientation] as? Int ?? 1
    }

    private static func copyWithoutGPS(_ data: Data) -> Data? {
        let out = NSMutableData()
        guard let src = CGImageSourceCreateWithData(data as CFData, nil), let type = CGImageSourceGetType(src),
              let dest = CGImageDestinationCreateWithData(out, type, CGImageSourceGetCount(src), nil) else { return nil }
        let options = [kCGImageMetadataShouldExcludeGPS: true] as CFDictionary
        return CGImageDestinationCopyImageSource(dest, src, options, nil) ? out as Data : nil
    }

    /// ImageIO retains PNG GPS chunks even with `kCGImageMetadataShouldExcludeGPS`, so remove EXIF and text chunks directly.
    private static func removingPNGMetadata(_ data: Data) -> Data? {
        let bytes = [UInt8](data)
        guard bytes.count >= 8 else { return nil }
        var out = Array(bytes[..<8])
        var i = 8
        while i < bytes.count {
            guard i + 12 <= bytes.count else { return nil }
            let end = i + 12 + bytes[i..<i + 4].reduce(0) { $0 << 8 | Int($1) }
            guard end <= bytes.count else { return nil }
            let name = String(decoding: bytes[i + 4..<i + 8], as: UTF8.self)
            if !["eXIf", "iTXt", "tEXt", "zTXt"].contains(name) { out += bytes[i..<end] }
            i = end
        }
        return Data(out)
    }

    /// ImageIO cannot write WebP, so cut `EXIF` and `XMP ` chunks out of the RIFF container and clear VP8X flags.
    public static func removingWebPMetadata(_ data: Data) -> Data? {
        let bytes = [UInt8](data)
        guard bytes.count >= 12 else { return nil }
        var out = Array(bytes[..<12])
        var i = 12
        while i < bytes.count {
            guard i + 8 <= bytes.count else { return nil }
            let name = String(decoding: bytes[i..<i + 4], as: UTF8.self)
            let size = (0..<4).reduce(0) { $0 | Int(bytes[i + 4 + $1]) << (8 * $1) }
            let end = i + 8 + size + size % 2
            guard end <= bytes.count else { return nil }
            if name != "EXIF", name != "XMP " {
                let at = out.count
                out += bytes[i..<end]
                // VP8X header flags: EXIF 0x08, XMP 0x04
                if name == "VP8X", size > 0 { out[at + 8] &= ~0x0C }
            }
            i = end
        }
        let riffSize = out.count - 8
        for k in 0..<4 { out[4 + k] = UInt8(riffSize >> (8 * k) & 0xFF) }
        return Data(out)
    }

    /// Re-encodes as JPEG on a white background without metadata, decoding at most the target pixel size.
    private static func jpeg(_ data: Data) -> Data? {
        guard let src = CGImageSourceCreateWithData(data as CFData, [kCGImageSourceShouldCache: false] as CFDictionary) else { return nil }
        // ImageIO applies orientation to PNG thumbnails reliably once properties have been queried.
        _ = CGImageSourceCopyPropertiesAtIndex(src, 0, nil)
        for (side, quality) in [(3072, 0.85), (2048, 0.82)] {
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceThumbnailMaxPixelSize: side,
            ]
            guard let image = CGImageSourceCreateThumbnailAtIndex(src, 0, options as CFDictionary),
                  let flat = onWhite(image) else { return nil }
            let out = NSMutableData()
            guard let dest = CGImageDestinationCreateWithData(out, UTType.jpeg.identifier as CFString, 1, nil) else { return nil }
            CGImageDestinationAddImage(dest, flat, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
            guard CGImageDestinationFinalize(dest) else { return nil }
            if out.length <= maxUploadBytes { return out as Data }
        }
        return nil
    }

    private static func onWhite(_ image: CGImage) -> CGImage? {
        let rgb = image.colorSpace.flatMap { $0.model == .rgb && $0.supportsOutput ? $0 : nil }
        guard let space = rgb ?? CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: 0,
                space: space, bitmapInfo: CGImageAlphaInfo.noneSkipLast.rawValue
              ) else { return nil }
        let frame = CGRect(x: 0, y: 0, width: image.width, height: image.height)
        ctx.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
        ctx.fill(frame)
        ctx.draw(image, in: frame)
        return ctx.makeImage()
    }
}
