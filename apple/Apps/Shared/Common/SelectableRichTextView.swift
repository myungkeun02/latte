import SwiftUI
import StudioCore
#if os(macOS)
import AppKit
private typealias PlatformFont = NSFont
private typealias PlatformColor = NSColor
#else
import UIKit
private typealias PlatformFont = UIFont
private typealias PlatformColor = UIColor
#endif

/// Cross-platform continuous drag-selectable rich text view backed by `NSTextView` (macOS) / `UITextView` (iOS).
/// Renders multiple coalesced Markdown prose blocks (headings, paragraphs, lists, quotes, inline formatting)
/// inside a single native text container so users can drag-select and copy across block boundaries cleanly.
struct SelectableRichTextView: View {
    var content: SelectableRichTextContent
    var compact: Bool = false
    var textColor: Color? = nil
    var onOpenLink: ((URL) -> Void)? = nil

    @Environment(\.openURL) private var openURL
    @Environment(\.colorScheme) private var colorScheme

    var body: some View {
        let attributed = SelectableRichTextFormatter.nsAttributedString(
            from: content,
            compact: compact,
            textColor: textColor,
            colorScheme: colorScheme
        )
        let linkHandler: (URL) -> Void = { url in
            if let onOpenLink {
                onOpenLink(url)
            } else {
                openURL(url)
            }
        }
        #if os(macOS)
        MacSelectableRichTextRepresentable(
            attributedText: attributed,
            contentFingerprint: contentFingerprint,
            onOpenLink: linkHandler
        )
        #else
        IOSSelectableRichTextRepresentable(
            attributedText: attributed,
            contentFingerprint: contentFingerprint,
            onOpenLink: linkHandler
        )
        #endif
    }

    private var contentFingerprint: Int {
        var hasher = Hasher()
        hasher.combine(content.plainText)
        hasher.combine(content.blockRanges)
        hasher.combine(compact)
        hasher.combine(colorScheme == .dark)
        hasher.combine(textColor)
        return hasher.finalize()
    }
}

/// Converts a pure-Swift `SelectableRichTextContent` into a styled `NSAttributedString` for AppKit/UIKit.
enum SelectableRichTextFormatter {
    static func nsAttributedString(
        from content: SelectableRichTextContent,
        compact: Bool,
        textColor: Color?,
        colorScheme: ColorScheme
    ) -> NSAttributedString {
        let baseFont = bodyFont(compact: compact)
        let baseColor = resolvedPlatformColor(textColor) ?? defaultTextColor
        let secondaryColor = resolvedPlatformColor(textColor)?.withAlphaComponent(0.82) ?? defaultSecondaryColor
        let linkColor = textColor != nil ? baseColor : defaultLinkColor
        let codeBgColor = textColor != nil
            ? baseColor.withAlphaComponent(0.16)
            : defaultCodeBackgroundColor(dark: colorScheme == .dark)

        let result = NSMutableAttributedString()
        let baseParagraph = NSMutableParagraphStyle()
        baseParagraph.lineSpacing = compact ? 2 : 3

        for run in content.attributed.runs {
            let segment = String(content.attributed[run.range].characters)
            guard !segment.isEmpty else { continue }
            var attrs: [NSAttributedString.Key: Any] = [
                .font: font(for: run.inlinePresentationIntent, base: baseFont),
                .foregroundColor: baseColor,
                .paragraphStyle: baseParagraph,
            ]
            if let intent = run.inlinePresentationIntent {
                if intent.contains(.code) {
                    attrs[.backgroundColor] = codeBgColor
                }
                if intent.contains(.strikethrough) {
                    attrs[.strikethroughStyle] = NSUnderlineStyle.single.rawValue
                }
            }
            if let url = run.link {
                attrs[.link] = url
                attrs[.foregroundColor] = linkColor
                attrs[.underlineStyle] = NSUnderlineStyle.single.rawValue
            }
            result.append(NSAttributedString(string: segment, attributes: attrs))
        }

        let totalLength = result.length
        for block in content.blockRanges {
            let loc = max(0, min(block.utf16Location, totalLength))
            let len = max(0, min(block.utf16Length, totalLength - loc))
            guard len > 0 else { continue }
            let range = NSRange(location: loc, length: len)

            switch block.kind {
            case .heading(let level):
                let headingStyle = NSMutableParagraphStyle()
                headingStyle.lineSpacing = compact ? 2 : 3
                headingStyle.paragraphSpacingBefore = compact ? 2 : 6
                let hFont = headingFont(level: level, compact: compact)
                result.addAttribute(.paragraphStyle, value: headingStyle, range: range)
                result.enumerateAttribute(.font, in: range, options: []) { value, subRange, _ in
                    let isMono = (value as? PlatformFont).map(Self.isMonospaced) ?? false
                    let targetFont = isMono ? monospacedFont(size: hFont.pointSize * 0.92, weight: .semibold) : hFont
                    result.addAttribute(.font, value: targetFont, range: subRange)
                }

            case .paragraph:
                break

            case .bulletItem:
                let listStyle = NSMutableParagraphStyle()
                listStyle.lineSpacing = compact ? 2 : 3
                listStyle.headIndent = 14
                listStyle.firstLineHeadIndent = 0
                result.addAttribute(.paragraphStyle, value: listStyle, range: range)

            case .numberedItem:
                let listStyle = NSMutableParagraphStyle()
                listStyle.lineSpacing = compact ? 2 : 3
                listStyle.headIndent = 18
                listStyle.firstLineHeadIndent = 0
                result.addAttribute(.paragraphStyle, value: listStyle, range: range)

            case .quote:
                let quoteStyle = NSMutableParagraphStyle()
                quoteStyle.lineSpacing = compact ? 2 : 3
                quoteStyle.headIndent = 12
                quoteStyle.firstLineHeadIndent = 12
                result.addAttribute(.paragraphStyle, value: quoteStyle, range: range)
                result.enumerateAttribute(.link, in: range, options: []) { value, subRange, _ in
                    if value == nil {
                        result.addAttribute(.foregroundColor, value: secondaryColor, range: subRange)
                    }
                }
            }
        }

        return result
    }

    private static func bodyFont(compact: Bool) -> PlatformFont {
        #if os(macOS)
        NSFont.preferredFont(forTextStyle: compact ? .callout : .body)
        #else
        UIFont.preferredFont(forTextStyle: compact ? .callout : .body)
        #endif
    }

    private static func headingFont(level: Int, compact: Bool) -> PlatformFont {
        #if os(macOS)
        let style: NSFont.TextStyle = level <= 1 ? .title2 : level == 2 ? .title3 : .headline
        let base = NSFont.preferredFont(forTextStyle: style)
        let size = compact ? max(13, base.pointSize - 1) : base.pointSize
        return NSFont.systemFont(ofSize: size, weight: .bold)
        #else
        let style: UIFont.TextStyle = level <= 1 ? .title2 : level == 2 ? .title3 : .headline
        let base = UIFont.preferredFont(forTextStyle: style)
        let size = compact ? max(14, base.pointSize - 1) : base.pointSize
        return UIFont.systemFont(ofSize: size, weight: .bold)
        #endif
    }

    private static func monospacedFont(size: CGFloat, weight: PlatformFont.Weight = .regular) -> PlatformFont {
        #if os(macOS)
        NSFont.monospacedSystemFont(ofSize: size, weight: weight)
        #else
        UIFont.monospacedSystemFont(ofSize: size, weight: weight)
        #endif
    }

    private static func font(for intent: InlinePresentationIntent?, base: PlatformFont) -> PlatformFont {
        guard let intent else { return base }
        if intent.contains(.code) {
            return monospacedFont(size: max(11, base.pointSize - 0.5))
        }
        let bold = intent.contains(.stronglyEmphasized)
        let italic = intent.contains(.emphasized)
        guard bold || italic else { return base }
        #if os(macOS)
        var traits: NSFontDescriptor.SymbolicTraits = base.fontDescriptor.symbolicTraits
        if bold { traits.insert(.bold) }
        if italic { traits.insert(.italic) }
        let desc = base.fontDescriptor.withSymbolicTraits(traits)
        return NSFont(descriptor: desc, size: base.pointSize) ?? base
        #else
        var traits = base.fontDescriptor.symbolicTraits
        if bold { traits.insert(.traitBold) }
        if italic { traits.insert(.traitItalic) }
        if let desc = base.fontDescriptor.withSymbolicTraits(traits) {
            return UIFont(descriptor: desc, size: base.pointSize)
        }
        return base
        #endif
    }

    private static func isMonospaced(_ font: PlatformFont) -> Bool {
        #if os(macOS)
        font.fontDescriptor.symbolicTraits.contains(.monoSpace)
        #else
        font.fontDescriptor.symbolicTraits.contains(.traitMonoSpace)
        #endif
    }

    private static var defaultTextColor: PlatformColor {
        #if os(macOS)
        .labelColor
        #else
        .label
        #endif
    }

    private static var defaultSecondaryColor: PlatformColor {
        #if os(macOS)
        .secondaryLabelColor
        #else
        .secondaryLabel
        #endif
    }

    private static var defaultLinkColor: PlatformColor {
        #if os(macOS)
        .linkColor
        #else
        .tintColor
        #endif
    }

    private static func defaultCodeBackgroundColor(dark: Bool) -> PlatformColor {
        #if os(macOS)
        NSColor.labelColor.withAlphaComponent(dark ? 0.14 : 0.08)
        #else
        UIColor.label.withAlphaComponent(dark ? 0.16 : 0.08)
        #endif
    }

    private static func resolvedPlatformColor(_ color: Color?) -> PlatformColor? {
        guard let color else { return nil }
        #if os(macOS)
        return NSColor(color)
        #else
        return UIColor(color)
        #endif
    }
}

#if os(macOS)
private final class ContinuousCopyNSTextView: NSTextView {
    override func copy(_ sender: Any?) {
        let full = attributedString().string as NSString
        let ranges = selectedRanges.map(\.rangeValue).filter { $0.length > 0 && $0.location + $0.length <= full.length }
        guard !ranges.isEmpty else {
            super.copy(sender)
            return
        }
        let raw = ranges.map { full.substring(with: $0) }.joined(separator: "\n")
        let normalized = MarkdownSelectionNormalizer.normalizeSelectedCopyText(raw)
        guard !normalized.isEmpty else {
            super.copy(sender)
            return
        }
        let pb = NSPasteboard.general
        pb.clearContents()
        pb.setString(normalized, forType: .string)
    }
}

private struct MacSelectableRichTextRepresentable: NSViewRepresentable {
    var attributedText: NSAttributedString
    var contentFingerprint: Int
    var onOpenLink: (URL) -> Void

    final class Coordinator: NSObject, NSTextViewDelegate {
        var onOpenLink: (URL) -> Void
        var lastFingerprint: Int?

        init(onOpenLink: @escaping (URL) -> Void) {
            self.onOpenLink = onOpenLink
        }

        func textView(_ textView: NSTextView, clickedOnLink link: Any, at charIndex: Int) -> Bool {
            if let url = link as? URL {
                onOpenLink(url)
                return true
            }
            if let str = link as? String, let url = URL(string: str) {
                onOpenLink(url)
                return true
            }
            return false
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onOpenLink: onOpenLink)
    }

    func makeNSView(context: Context) -> ContinuousCopyNSTextView {
        let textView = ContinuousCopyNSTextView()
        textView.isEditable = false
        textView.isSelectable = true
        textView.drawsBackground = false
        textView.backgroundColor = .clear
        textView.isVerticallyResizable = true
        textView.isHorizontallyResizable = false
        textView.textContainerInset = .zero
        textView.textContainer?.lineFragmentPadding = 0
        textView.textContainer?.widthTracksTextView = true
        textView.isAutomaticLinkDetectionEnabled = false
        textView.isAutomaticQuoteSubstitutionEnabled = false
        textView.isAutomaticDashSubstitutionEnabled = false
        textView.linkTextAttributes = [
            .cursor: NSCursor.pointingHand,
        ]
        textView.delegate = context.coordinator
        textView.textStorage?.setAttributedString(attributedText)
        context.coordinator.lastFingerprint = contentFingerprint
        return textView
    }

    func updateNSView(_ nsView: ContinuousCopyNSTextView, context: Context) {
        context.coordinator.onOpenLink = onOpenLink
        if context.coordinator.lastFingerprint != contentFingerprint {
            let savedSelection = nsView.selectedRanges
            nsView.textStorage?.setAttributedString(attributedText)
            context.coordinator.lastFingerprint = contentFingerprint
            let maxLen = nsView.attributedString().length
            let clamped = savedSelection.compactMap { val -> NSValue? in
                let r = val.rangeValue
                guard r.location <= maxLen else { return nil }
                return NSValue(range: NSRange(location: r.location, length: min(r.length, maxLen - r.location)))
            }
            if !clamped.isEmpty { nsView.selectedRanges = clamped }
            nsView.invalidateIntrinsicContentSize()
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, nsView: ContinuousCopyNSTextView, context: Context) -> CGSize? {
        let targetWidth = max(1, proposal.width ?? 640)
        guard let container = nsView.textContainer, let layout = nsView.layoutManager else {
            return nil
        }
        container.containerSize = NSSize(width: targetWidth, height: .greatestFiniteMagnitude)
        layout.ensureLayout(for: container)
        let used = layout.usedRect(for: container)
        let fittedWidth = min(targetWidth, ceil(used.width) + 2)
        return CGSize(width: max(1, fittedWidth), height: max(1, ceil(used.height)))
    }
}
#else
private final class ContinuousCopyUITextView: UITextView {
    override func copy(_ sender: Any?) {
        let full = (attributedText?.string ?? text ?? "") as NSString
        let range = selectedRange
        guard range.length > 0, range.location + range.length <= full.length else {
            super.copy(sender)
            return
        }
        let raw = full.substring(with: range)
        let normalized = MarkdownSelectionNormalizer.normalizeSelectedCopyText(raw)
        guard !normalized.isEmpty else {
            super.copy(sender)
            return
        }
        UIPasteboard.general.string = normalized
    }
}

private struct IOSSelectableRichTextRepresentable: UIViewRepresentable {
    var attributedText: NSAttributedString
    var contentFingerprint: Int
    var onOpenLink: (URL) -> Void

    final class Coordinator: NSObject, UITextViewDelegate {
        var onOpenLink: (URL) -> Void
        var lastFingerprint: Int?

        init(onOpenLink: @escaping (URL) -> Void) {
            self.onOpenLink = onOpenLink
        }

        func textView(
            _ textView: UITextView,
            primaryActionFor textItem: UITextItem,
            defaultAction: UIAction
        ) -> UIAction? {
            if case .link(let url) = textItem.content {
                return UIAction { [weak self] _ in self?.onOpenLink(url) }
            }
            return defaultAction
        }
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(onOpenLink: onOpenLink)
    }

    func makeUIView(context: Context) -> ContinuousCopyUITextView {
        let textView = ContinuousCopyUITextView()
        textView.isEditable = false
        textView.isSelectable = true
        textView.isScrollEnabled = false
        textView.backgroundColor = .clear
        textView.textContainerInset = .zero
        textView.textContainer.lineFragmentPadding = 0
        textView.dataDetectorTypes = []
        textView.adjustsFontForContentSizeCategory = true
        textView.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        textView.delegate = context.coordinator
        textView.attributedText = attributedText
        context.coordinator.lastFingerprint = contentFingerprint
        return textView
    }

    func updateUIView(_ uiView: ContinuousCopyUITextView, context: Context) {
        context.coordinator.onOpenLink = onOpenLink
        if context.coordinator.lastFingerprint != contentFingerprint {
            let savedRange = uiView.selectedRange
            uiView.attributedText = attributedText
            context.coordinator.lastFingerprint = contentFingerprint
            let maxLen = uiView.attributedText.length
            if savedRange.location <= maxLen {
                uiView.selectedRange = NSRange(location: savedRange.location, length: min(savedRange.length, maxLen - savedRange.location))
            }
        }
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: ContinuousCopyUITextView, context: Context) -> CGSize? {
        let targetWidth = max(1, proposal.width ?? 340)
        let fitted = uiView.sizeThatFits(CGSize(width: targetWidth, height: .greatestFiniteMagnitude))
        return CGSize(width: min(targetWidth, ceil(fitted.width) + 2), height: max(1, ceil(fitted.height)))
    }
}
#endif
